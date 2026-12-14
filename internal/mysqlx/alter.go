package mysqlx

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// ColumnDef is the editable part of a table column. Extra/index semantics are
// preserved from the existing column; names of existing columns are immutable.
type ColumnDef struct {
	Name       string  `json:"name"`
	ColumnType string  `json:"columnType"`
	Nullable   bool    `json:"nullable"`
	Default    *string `json:"default"`
	Comment    string  `json:"comment"`
}

var columnTypeRE = regexp.MustCompile(`(?i)^[a-z][a-z0-9_]*(?:\s*\([^()]*\))?(?:\s+(?:unsigned|zerofill|character\s+set\s+[a-z0-9_]+|collate\s+[a-z0-9_]+))*$`)
var defaultExprRE = regexp.MustCompile(`(?i)^(current_timestamp|current_date|current_time|localtime|localtimestamp|utc_timestamp|current_user|current_role)(\(\d*\))?$`)

func sqlStringLiteral(v string) string {
	v = strings.ReplaceAll(v, `\`, `\\`)
	v = strings.ReplaceAll(v, `'`, `''`)
	return "'" + v + "'"
}

func normalizedColumnType(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(strings.TrimSpace(s)), " "))
}

func isCharacterColumnType(s string) bool {
	base := strings.ToLower(strings.TrimSpace(s))
	if i := strings.IndexAny(base, "( \t"); i >= 0 {
		base = base[:i]
	}
	switch base {
	case "char", "varchar", "tinytext", "text", "mediumtext", "longtext", "enum", "set":
		return true
	}
	return false
}

func sameColumnDef(c TableColumn, d ColumnDef) bool {
	if normalizedColumnType(c.ColumnType) != normalizedColumnType(d.ColumnType) {
		return false
	}
	if c.Nullable != d.Nullable || strings.TrimSpace(c.Comment) != strings.TrimSpace(d.Comment) {
		return false
	}
	if c.Default == nil || d.Default == nil {
		return c.Default == nil && d.Default == nil
	}
	return *c.Default == *d.Default
}

// columnDefinition renders the full definition for MODIFY/ADD. Existing
// column-level charset, collation, auto_increment and ON UPDATE options are
// preserved so a type edit does not silently drop them.
func columnDefinition(existing *TableColumn, d ColumnDef) (string, error) {
	typ := strings.TrimSpace(d.ColumnType)
	if typ == "" || !columnTypeRE.MatchString(typ) {
		return "", fmt.Errorf("字段 %q 的类型不合法: %q", d.Name, d.ColumnType)
	}
	if existing != nil && existing.Generated {
		return "", fmt.Errorf("字段 %q 是生成列，暂不支持修改", d.Name)
	}
	var b strings.Builder
	b.WriteString("`" + strings.ReplaceAll(d.Name, "`", "``") + "` ")
	b.WriteString(typ)
	if existing != nil && !existing.Binary && existing.Charset != "" && isCharacterColumnType(typ) {
		b.WriteString(" CHARACTER SET " + existing.Charset)
		if existing.Collation != "" {
			b.WriteString(" COLLATE " + existing.Collation)
		}
	}
	if d.Nullable {
		b.WriteString(" NULL")
	} else {
		b.WriteString(" NOT NULL")
	}
	if d.Default != nil {
		raw := strings.TrimSpace(*d.Default)
		if defaultExprRE.MatchString(raw) {
			b.WriteString(" DEFAULT " + raw)
		} else {
			b.WriteString(" DEFAULT " + sqlStringLiteral(*d.Default))
		}
	}
	if existing != nil {
		extraLower := strings.ToLower(existing.Extra)
		if existing.AutoIncr {
			b.WriteString(" AUTO_INCREMENT")
		}
		if strings.Contains(extraLower, "on update current_timestamp") {
			b.WriteString(" ON UPDATE CURRENT_TIMESTAMP")
		}
	}
	if strings.TrimSpace(d.Comment) != "" {
		b.WriteString(" COMMENT " + sqlStringLiteral(d.Comment))
	}
	return b.String(), nil
}

// AlterTableColumns applies column additions, modifications and removals in a
// single ALTER TABLE statement. It intentionally does not support renaming:
// existing column names are matched against the current table.
func (s *Session) AlterTableColumns(ctx context.Context, db, table string, desired []ColumnDef) (string, error) {
	s.runMu.Lock()
	defer s.runMu.Unlock()

	if strings.TrimSpace(db) == "" || strings.TrimSpace(table) == "" {
		return "", errors.New("db and table are required")
	}
	if len(desired) == 0 {
		return "", errors.New("至少保留一个字段")
	}
	// Verify it is a base table, not a view.
	var tableType string
	err := s.conn.QueryRowContext(ctx,
		`SELECT TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?`,
		db, table).Scan(&tableType)
	if err == sql.ErrNoRows {
		return "", fmt.Errorf("表 %s.%s 不存在", db, table)
	}
	if err != nil {
		return "", err
	}
	if tableType != "BASE TABLE" {
		return "", errors.New("只能编辑普通表的字段")
	}
	existing, err := s.columns(ctx, db, table)
	if err != nil {
		return "", err
	}
	oldByName := make(map[string]TableColumn, len(existing))
	for _, c := range existing {
		oldByName[c.Name] = c
	}
	seen := map[string]bool{}
	for _, d := range desired {
		name := strings.TrimSpace(d.Name)
		if name == "" {
			return "", errors.New("字段名不能为空")
		}
		if len(name) > 64 || strings.ContainsRune(name, 0) {
			return "", fmt.Errorf("字段名 %q 不合法", name)
		}
		if seen[name] {
			return "", fmt.Errorf("字段名 %q 重复", name)
		}
		seen[name] = true
	}

	var clauses []string
	for _, d := range desired {
		d.Name = strings.TrimSpace(d.Name)
		if old, ok := oldByName[d.Name]; ok {
			if sameColumnDef(old, d) {
				continue
			}
			def, err := columnDefinition(&old, d)
			if err != nil {
				return "", err
			}
			clauses = append(clauses, "MODIFY COLUMN "+def)
		} else {
			def, err := columnDefinition(nil, d)
			if err != nil {
				return "", err
			}
			clauses = append(clauses, "ADD COLUMN "+def)
		}
	}
	for _, old := range existing {
		if !seen[old.Name] {
			clauses = append(clauses, "DROP COLUMN `"+strings.ReplaceAll(old.Name, "`", "``")+"`")
		}
	}
	if len(clauses) == 0 {
		return "", nil
	}
	sqlText := "ALTER TABLE " + QuoteIdent(db) + "." + QuoteIdent(table) + "\n  " + strings.Join(clauses, ",\n  ")
	if _, err := s.conn.ExecContext(ctx, sqlText); err != nil {
		return "", err
	}
	return sqlText, nil
}
