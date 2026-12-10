package mysqlx

import (
	"context"
	"database/sql"
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"
)

const maxCellBytes = 1 << 20 // 1 MiB per cell in JSON responses

type Column struct {
	Name     string `json:"name"`
	DBType   string `json:"dbType"`
	Nullable bool   `json:"nullable"`
	Binary   bool   `json:"binary"`
	Numeric  bool   `json:"numeric"`
	Length   int64  `json:"length,omitempty"`
	Decimals int64  `json:"decimals,omitempty"`
}

type ResultSet struct {
	Index int `json:"index"`
	// Offset is the row offset this result set started at; HasMore reports
	// that the server stopped at the row cap.
	Offset       int      `json:"offset"`
	HasMore      bool     `json:"hasMore"`
	// Database/Table/PrimaryKey describe the single table a SELECT reads from,
	// so the query result grid can edit and delete rows by their real key.
	Database   string   `json:"database,omitempty"`
	Table      string   `json:"table,omitempty"`
	PrimaryKey []string `json:"primaryKey,omitempty"`
	Statement    string   `json:"statement"`
	Columns      []Column `json:"columns"`
	Rows         [][]any  `json:"rows"`
	RowCount     int      `json:"rowCount"`
	Truncated    bool     `json:"truncated"`
	Affected     int64    `json:"affected"`
	LastInsertID int64    `json:"lastInsertId"`
	Message      string   `json:"message"`
	DurationMS   int64    `json:"durationMs"`
}

func describeColumns(names []string, types []*sql.ColumnType) []Column {
	out := make([]Column, len(names))
	for i, name := range names {
		col := Column{Name: name}
		if i < len(types) && types[i] != nil {
			ct := types[i]
			col.DBType = ct.DatabaseTypeName()
			col.Nullable, _ = ct.Nullable()
			if l, ok := ct.Length(); ok {
				col.Length = l
			}
			if _, scale, ok := ct.DecimalSize(); ok {
				col.Decimals = scale
			}
		}
		base := strings.ToUpper(col.DBType)
		col.Binary = isBinaryType(base)
		col.Numeric = isNumericType(base)
		out[i] = col
	}
	return out
}

func EncodeCell(raw sql.RawBytes, col Column) any {
	if raw == nil {
		return nil
	}
	if col.Binary {
		data := raw
		suffix := ""
		if len(data) > maxCellBytes/2 {
			data = data[:maxCellBytes/2]
			suffix = "…"
		}
		return "0x" + hex.EncodeToString(data) + suffix
	}
	if len(raw) > maxCellBytes {
		raw = raw[:maxCellBytes]
		s := string(raw)
		if !utf8.ValidString(s) {
			s = strings.ToValidUTF8(s, "\uFFFD")
		}
		return s + "…"
	}
	s := string(raw)
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "\uFFFD")
	}
	return s
}

// baseType normalizes a MySQL type name to its base form: it drops the
// length/precision suffix and the UNSIGNED / ZEROFILL modifiers. Both
// DATA_TYPE ("varbinary") and COLUMN_TYPE ("varbinary(255)") therefore map to
// the same value, so the table grid and the query editor agree on a column's
// nature.
func baseType(t string) string {
	t = strings.ToUpper(strings.TrimSpace(t))
	if i := strings.IndexByte(t, '('); i >= 0 {
		t = t[:i]
	}
	t = strings.ReplaceAll(t, "UNSIGNED", "")
	t = strings.ReplaceAll(t, "ZEROFILL", "")
	return strings.TrimSpace(t)
}

var fromTableRe = regexp.MustCompile("(?is)\\bfrom\\s+((?:`[^`]+`|[A-Za-z0-9_$]+)(?:\\s*\\.\\s*(?:`[^`]+`|[A-Za-z0-9_$]+))?)")

// parseFromTable extracts the first real table of a simple SELECT.
func parseFromTable(stmt string) (string, string, bool) {
	m := fromTableRe.FindStringSubmatch(stmt)
	if m == nil {
		return "", "", false
	}
	clean := func(s string) string { return strings.Trim(strings.TrimSpace(s), "`") }
	parts := strings.Split(m[1], ".")
	if len(parts) == 2 {
		return clean(parts[0]), clean(parts[1]), true
	}
	return "", clean(parts[0]), true
}

// resultKey reports the row identity of a query result: for a single-table
// SELECT whose primary key columns are all projected, the grid can edit and
// delete rows exactly like the table browser.
func (s *Session) resultKey(ctx context.Context, db, stmt string, cols []Column) (string, string, []string) {
	if !IsReadStatement(stmt) {
		return "", "", nil
	}
	lower := strings.ToLower(stmt)
	if strings.Contains(lower, " join ") || strings.Contains(lower, " union ") {
		return "", "", nil
	}
	dbName, table, ok := parseFromTable(stmt)
	if !ok || table == "" {
		return "", "", nil
	}
	if dbName == "" {
		s.mu.Lock()
		dbName = s.currentDB
		s.mu.Unlock()
		if db == "" && dbName == "" {
			return "", "", nil
		}
	}
	if dbName == "" {
		dbName = db
	}
	pk, err := s.primaryKey(ctx, dbName, table)
	if err != nil || len(pk) == 0 {
		return "", "", nil
	}
	have := make(map[string]bool, len(cols))
	for _, c := range cols {
		have[strings.ToLower(c.Name)] = true
	}
	for _, k := range pk {
		if !have[strings.ToLower(k)] {
			return "", "", nil
		}
	}
	return dbName, table, pk
}

func isBinaryType(t string) bool {
	switch baseType(t) {
	case "BINARY", "VARBINARY", "TINYBLOB", "BLOB", "MEDIUMBLOB", "LONGBLOB",
		"GEOMETRY", "POINT", "LINESTRING", "POLYGON", "MULTIPOINT", "MULTILINESTRING",
		"MULTIPOLYGON", "GEOMETRYCOLLECTION":
		return true
	}
	return false
}

func isNumericType(t string) bool {
	switch baseType(t) {
	case "TINYINT", "SMALLINT", "MEDIUMINT", "INT", "INTEGER", "BIGINT",
		"DECIMAL", "NUMERIC", "FLOAT", "DOUBLE", "REAL", "BIT", "YEAR":
		return true
	}
	return false
}

// QueryCell re-executes the statement and returns one cell in full. The grid
// truncates cells to keep responses small; the detail panel needs the original
// value, including values larger than the response cap.
func (s *Session) QueryCell(ctx context.Context, sqlText string, row int, column string) (string, bool, int64, error) {
	s.runMu.Lock()
	defer s.runMu.Unlock()

	if strings.TrimSpace(sqlText) == "" {
		return "", false, 0, fmt.Errorf("sql is required")
	}
	rows, err := s.conn.QueryContext(ctx, sqlText)
	if err != nil {
		return "", false, 0, err
	}
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return "", false, 0, err
	}
	target := -1
	for i, name := range cols {
		if name == column {
			target = i
			break
		}
	}
	if target < 0 {
		return "", false, 0, fmt.Errorf("column %q is not in the result set", column)
	}
	types, _ := rows.ColumnTypes()
	defs := describeColumns(cols, types)
	values := make([]sql.RawBytes, len(cols))
	ptrs := make([]any, len(cols))
	for i := range values {
		ptrs[i] = &values[i]
	}
	for i := 0; rows.Next(); i++ {
		if err := rows.Scan(ptrs...); err != nil {
			return "", false, 0, err
		}
		if i != row {
			continue
		}
		v := values[target]
		if v == nil {
			return "", true, 0, nil
		}
		size := int64(len(v))
		if len(v) > 8<<20 {
			v = v[:8<<20]
		}
		if defs[target].Binary {
			return "0x" + hex.EncodeToString(v), false, size, nil
		}
		return string(v), false, size, nil
	}
	return "", false, 0, fmt.Errorf("row %d is not in the result set", row)
}

// SplitStatements splits a SQL script on top-level semicolons. Quotes,
// backticks, line comments and block comments are respected.
func SplitStatements(script string) []string {
	var (
		out     []string
		start   int
		i       int
		n       = len(script)
		inQuote byte
	)
	flush := func(end int) {
		part := strings.TrimSpace(script[start:end])
		if part != "" && !onlyComments(part) {
			out = append(out, part)
		}
	}
	for i < n {
		c := script[i]
		switch {
		case inQuote != 0:
			if c == '\\' && inQuote != '`' && i+1 < n {
				i += 2
				continue
			}
			if c == inQuote {
				if i+1 < n && script[i+1] == inQuote {
					i += 2
					continue
				}
				inQuote = 0
			}
			i++
		case c == '\'' || c == '"' || c == '`':
			inQuote = c
			i++
		case c == '-' && i+1 < n && script[i+1] == '-' && (i+2 >= n || script[i+2] == ' ' || script[i+2] == '\t' || script[i+2] == '\n' || script[i+2] == '\r'):
			for i < n && script[i] != '\n' {
				i++
			}
		case c == '#':
			for i < n && script[i] != '\n' {
				i++
			}
		case c == '/' && i+1 < n && script[i+1] == '*':
			i += 2
			for i+1 < n && !(script[i] == '*' && script[i+1] == '/') {
				i++
			}
			if i+1 < n {
				i += 2
			}
		case c == ';':
			flush(i)
			i++
			start = i
		default:
			i++
		}
	}
	flush(n)
	return out
}

func onlyComments(s string) bool {
	for {
		s = strings.TrimSpace(s)
		switch {
		case s == "":
			return true
		case strings.HasPrefix(s, "--"), strings.HasPrefix(s, "#"):
			if idx := strings.IndexByte(s, '\n'); idx >= 0 {
				s = s[idx+1:]
				continue
			}
			return true
		case strings.HasPrefix(s, "/*"):
			idx := strings.Index(s, "*/")
			if idx < 0 {
				return true
			}
			s = s[idx+2:]
			continue
		default:
			return false
		}
	}
}

// IsReadStatement reports whether a statement is expected to produce a result
// set, so it must go through QueryContext rather than ExecContext.
func IsReadStatement(stmt string) bool {
	s := stripLeadingComments(stmt)
	if s == "" {
		return false
	}
	word := strings.ToUpper(firstWord(s))
	switch word {
	case "SELECT", "SHOW", "DESC", "DESCRIBE", "EXPLAIN", "WITH", "VALUES", "TABLE", "CALL", "HELP":
		return true
	}
	return false
}

func stripLeadingComments(s string) string {
	for {
		s = strings.TrimSpace(s)
		switch {
		case strings.HasPrefix(s, "--"), strings.HasPrefix(s, "#"):
			if idx := strings.IndexByte(s, '\n'); idx >= 0 {
				s = s[idx+1:]
				continue
			}
			return ""
		case strings.HasPrefix(s, "/*"):
			idx := strings.Index(s, "*/")
			if idx < 0 {
				return ""
			}
			s = s[idx+2:]
			continue
		}
		return s
	}
}

func firstWord(s string) string {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '(' || c == ';' {
			return s[:i]
		}
	}
	return s
}

// scanRows drains rows into JSON-friendly cells, stopping after maxRows.
func scanRows(rows *sql.Rows, maxRows int) ([]Column, [][]any, bool, error) {
	cols, err := rows.Columns()
	if err != nil {
		return nil, nil, false, err
	}
	types, _ := rows.ColumnTypes()
	columns := describeColumns(cols, types)

	values := make([]sql.RawBytes, len(cols))
	ptrs := make([]any, len(cols))
	for i := range values {
		ptrs[i] = &values[i]
	}

	capacity := maxRows
	if capacity > 1000 {
		capacity = 1000
	}
	if capacity < 64 {
		capacity = 64
	}
	data := make([][]any, 0, capacity)
	truncated := false
	for rows.Next() {
		if len(data) >= maxRows {
			truncated = true
			break
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, nil, false, err
		}
		row := make([]any, len(cols))
		for i := range values {
			row[i] = EncodeCell(values[i], columns[i])
		}
		data = append(data, row)
	}
	return columns, data, truncated, rows.Err()
}
