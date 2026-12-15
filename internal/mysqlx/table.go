package mysqlx

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/csv"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"
)

// exportRowLimit caps a streaming CSV export; reaching it is reported in the
// file itself instead of silently dropping the remainder.
const exportRowLimit = 500000

type RowFilter struct {
	Column string `json:"column"`
	Op     string `json:"op"`
	Value  string `json:"value"`
	Value2 string `json:"value2,omitempty"`
	// Values carries the IN list as separate items, so a value containing a
	// comma no longer has to be split.
	Values    []string `json:"values,omitempty"`
	Connector string   `json:"connector,omitempty"` // and (default) | or
	Disabled  bool     `json:"disabled,omitempty"`
}

type RowOrder struct {
	Column string `json:"column"`
	Desc   bool   `json:"desc"`
}

type RowsRequest struct {
	Database    string      `json:"database"`
	Table       string      `json:"table"`
	Limit       int         `json:"limit"`
	Offset      int         `json:"offset"`
	Order       []RowOrder  `json:"orderBy"`
	Filters     []RowFilter `json:"filters"`
	Count       bool        `json:"count"`
	DefaultSort bool        `json:"defaultSort"`
}

type RowsResult struct {
	Columns []Column `json:"columns"`
	Rows    [][]any  `json:"rows"`
	// PrimaryKey is the row identity used for editing: the primary key, or a
	// NOT NULL unique key when the table has none.
	PrimaryKey []string `json:"primaryKey"`
	// ReadOnly is set when no usable row identity exists.
	ReadOnly       bool   `json:"readOnly"`
	ReadOnlyReason string `json:"readOnlyReason,omitempty"`
	Total          *int64 `json:"total"`
	Truncated      bool   `json:"truncated"`
	DurationMS     int64  `json:"durationMs"`
	Type           string `json:"type"`
	Engine         string `json:"engine"`
	Comment        string `json:"comment"`
	// EffectiveSQL is the exact statement the server ran, with the filters,
	// ordering and paging applied. The UI shows this instead of re-implementing
	// the predicate builder in JavaScript, where the parentheses used to differ
	// from what the backend executed.
	EffectiveSQL string `json:"effectiveSql"`
}

type UpdateRowRequest struct {
	Database string             `json:"database"`
	Table    string             `json:"table"`
	PK       map[string]*string `json:"pk"`
	Changes  map[string]*string `json:"changes"`
	// Expected holds the values the client read; they become extra WHERE
	// predicates so a concurrent edit is reported instead of overwritten.
	Expected map[string]*string `json:"expected,omitempty"`
}

type InsertRowRequest struct {
	Database string             `json:"database"`
	Table    string             `json:"table"`
	Values   map[string]*string `json:"values"`
}

type DeleteRowRequest struct {
	Database string             `json:"database"`
	Table    string             `json:"table"`
	PK       map[string]*string `json:"pk"`
}

func (s *Session) Rows(ctx context.Context, req RowsRequest) (*RowsResult, error) {
	s.runMu.Lock()
	defer s.runMu.Unlock()

	if req.Limit <= 0 {
		req.Limit = 200
	}
	if req.Limit > 5000 {
		req.Limit = 5000
	}
	if req.Offset < 0 {
		req.Offset = 0
	}
	start := time.Now()

	cols, err := s.columns(ctx, req.Database, req.Table)
	if err != nil {
		return nil, err
	}
	colMap := columnMap(cols)
	where, args, err := buildWhere(colMap, req.Filters)
	if err != nil {
		return nil, err
	}
	pk, keyNote, err := s.rowKey(ctx, req.Database, req.Table, colMap)
	if err != nil {
		return nil, err
	}
	orderReq := req.Order
	if len(orderReq) == 0 && req.DefaultSort && len(pk) > 0 {
		for _, name := range pk {
			orderReq = append(orderReq, RowOrder{Column: name, Desc: true})
		}
	}
	order, err := buildOrder(colMap, pk, orderReq)
	if err != nil {
		return nil, err
	}

	base := "SELECT * FROM " + QuoteIdent(req.Database) + "." + QuoteIdent(req.Table) + where
	sqlText := base + order + " LIMIT ? OFFSET ?"
	qargs := append(append([]any{}, args...), req.Limit+1, req.Offset)

	rows, err := s.conn.QueryContext(ctx, sqlText, qargs...)
	if err != nil {
		return nil, err
	}
	resultCols, data, truncated, err := scanRows(rows, req.Limit+1)
	rows.Close()
	if err != nil {
		return nil, err
	}
	if len(data) > req.Limit {
		data = data[:req.Limit]
		truncated = true
	}

	out := &RowsResult{
		Columns:    resultCols,
		Rows:       data,
		PrimaryKey: pk,
		Truncated:  truncated,
		DurationMS: time.Since(start).Milliseconds(),
		// Report the statement that actually ran; the frontend must not rebuild
		// the predicate itself, because a hand-built copy can nest AND/OR
		// differently and then query something else than what it displays.
		EffectiveSQL:   FormatSQL(sqlText, qargs),
		ReadOnly:       len(pk) == 0,
		ReadOnlyReason: keyNote,
	}
	_ = s.conn.QueryRowContext(ctx,
		`SELECT TABLE_TYPE, IFNULL(ENGINE,''), IFNULL(TABLE_COMMENT,'')
		   FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?`,
		req.Database, req.Table).Scan(&out.Type, &out.Engine, &out.Comment)
	if out.Type == "VIEW" || out.Type == "SYSTEM VIEW" {
		out.Type = "VIEW"
	} else if out.Type == "BASE TABLE" {
		out.Type = "TABLE"
	}

	if req.Count {
		cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		var total int64
		err := s.conn.QueryRowContext(cctx, "SELECT COUNT(*) FROM "+QuoteIdent(req.Database)+"."+QuoteIdent(req.Table)+where, args...).Scan(&total)
		cancel()
		if err == nil {
			out.Total = &total
		}
	}
	return out, nil
}

func (s *Session) UpdateRow(ctx context.Context, req UpdateRowRequest) (int64, error) {
	s.runMu.Lock()
	defer s.runMu.Unlock()

	if len(req.Changes) == 0 {
		return 0, fmt.Errorf("no changed values")
	}
	cols, err := s.columns(ctx, req.Database, req.Table)
	if err != nil {
		return 0, err
	}
	colMap := columnMap(cols)
	pk, keyNote, err := s.rowKey(ctx, req.Database, req.Table, colMap)
	if err != nil {
		return 0, err
	}
	if len(pk) == 0 {
		return 0, fmt.Errorf("%s", keyNote)
	}
	if err := checkPK(pk, req.PK); err != nil {
		return 0, err
	}

	sets := make([]string, 0, len(req.Changes))
	args := make([]any, 0, len(req.Changes)+len(pk))
	for name, val := range req.Changes {
		if _, ok := colMap[name]; !ok {
			return 0, fmt.Errorf("unknown column %q", name)
		}
		// Rewriting a primary key through the grid is ambiguous (the WHERE
		// clause still uses the old value), so it is only allowed through the
		// generated-SQL flow.
		if containsString(pk, name) {
			return 0, fmt.Errorf("primary key column %q cannot be edited in the grid; generate the SQL instead", name)
		}
		sets = append(sets, QuoteIdent(name)+"=?")
		args = append(args, nullableString(val))
	}
	wheres := make([]string, 0, len(pk)+len(req.Expected))
	for _, name := range pk {
		wheres = append(wheres, QuoteIdent(name)+" <=> ?")
		args = append(args, nullableString(req.PK[name]))
	}
	// Optimistic lock: only update when the values the user saw are still
	// current, otherwise report that the row changed underneath.
	for name, want := range req.Expected {
		if _, ok := colMap[name]; !ok {
			return 0, fmt.Errorf("unknown expected column %q", name)
		}
		if containsString(pk, name) {
			continue
		}
		wheres = append(wheres, QuoteIdent(name)+" <=> ?")
		args = append(args, nullableString(want))
	}

	sqlText := "UPDATE " + QuoteIdent(req.Database) + "." + QuoteIdent(req.Table) +
		" SET " + strings.Join(sets, ", ") + " WHERE " + strings.Join(wheres, " AND ") + " LIMIT 1"
	res, err := s.conn.ExecContext(ctx, sqlText, args...)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func (s *Session) InsertRow(ctx context.Context, req InsertRowRequest) (int64, error) {
	s.runMu.Lock()
	defer s.runMu.Unlock()

	cols, err := s.columns(ctx, req.Database, req.Table)
	if err != nil {
		return 0, err
	}
	colMap := columnMap(cols)
	names := make([]string, 0, len(req.Values))
	args := make([]any, 0, len(req.Values))
	for name, val := range req.Values {
		if _, ok := colMap[name]; !ok {
			return 0, fmt.Errorf("unknown column %q", name)
		}
		names = append(names, QuoteIdent(name))
		args = append(args, nullableString(val))
	}
	var sqlText string
	if len(names) == 0 {
		sqlText = "INSERT INTO " + QuoteIdent(req.Database) + "." + QuoteIdent(req.Table) + " () VALUES ()"
	} else {
		marks := make([]string, len(names))
		for i := range marks {
			marks[i] = "?"
		}
		sqlText = "INSERT INTO " + QuoteIdent(req.Database) + "." + QuoteIdent(req.Table) +
			" (" + strings.Join(names, ", ") + ") VALUES (" + strings.Join(marks, ", ") + ")"
	}
	res, err := s.conn.ExecContext(ctx, sqlText, args...)
	if err != nil {
		return 0, err
	}
	id, _ := res.LastInsertId()
	return id, nil
}

func (s *Session) DeleteRow(ctx context.Context, req DeleteRowRequest) (int64, error) {
	s.runMu.Lock()
	defer s.runMu.Unlock()

	cols, err := s.columns(ctx, req.Database, req.Table)
	if err != nil {
		return 0, err
	}
	pk, keyNote, err := s.rowKey(ctx, req.Database, req.Table, columnMap(cols))
	if err != nil {
		return 0, err
	}
	if len(pk) == 0 {
		return 0, fmt.Errorf("%s", keyNote)
	}
	if err := checkPK(pk, req.PK); err != nil {
		return 0, err
	}
	wheres := make([]string, 0, len(pk))
	args := make([]any, 0, len(pk))
	for _, name := range pk {
		wheres = append(wheres, QuoteIdent(name)+" <=> ?")
		args = append(args, nullableString(req.PK[name]))
	}
	sqlText := "DELETE FROM " + QuoteIdent(req.Database) + "." + QuoteIdent(req.Table) +
		" WHERE " + strings.Join(wheres, " AND ") + " LIMIT 1"
	res, err := s.conn.ExecContext(ctx, sqlText, args...)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// ExportTable streams the whole table (with filters/order) as CSV.
func (s *Session) ExportTable(ctx context.Context, req RowsRequest, w io.Writer) (int64, error) {
	s.runMu.Lock()
	defer s.runMu.Unlock()

	cols, err := s.columns(ctx, req.Database, req.Table)
	if err != nil {
		return 0, err
	}
	colMap := columnMap(cols)
	where, args, err := buildWhere(colMap, req.Filters)
	if err != nil {
		return 0, err
	}
	pk, _ := s.primaryKey(ctx, req.Database, req.Table)
	order, err := buildOrder(colMap, pk, req.Order)
	if err != nil {
		return 0, err
	}
	sqlText := "SELECT * FROM " + QuoteIdent(req.Database) + "." + QuoteIdent(req.Table) + where + order +
		fmt.Sprintf(" LIMIT %d", exportRowLimit)
	rows, err := s.conn.QueryContext(ctx, sqlText, args...)
	if err != nil {
		return 0, err
	}
	defer rows.Close()

	header, err := rows.Columns()
	if err != nil {
		return 0, err
	}
	buf := bufio.NewWriterSize(w, 64*1024)
	cw := csv.NewWriter(buf)
	if err := cw.Write(header); err != nil {
		return 0, err
	}
	types, _ := rows.ColumnTypes()
	colDefs := describeColumns(header, types)
	values := make([]sql.RawBytes, len(header))
	ptrs := make([]any, len(header))
	for i := range values {
		ptrs[i] = &values[i]
	}
	var count int64
	for rows.Next() {
		if err := rows.Scan(ptrs...); err != nil {
			return count, err
		}
		record := make([]string, len(header))
		for i := range values {
			cell := EncodeCell(values[i], colDefs[i])
			if cell == nil {
				record[i] = ""
				continue
			}
			record[i] = fmt.Sprint(cell)
		}
		if err := cw.Write(record); err != nil {
			return count, err
		}
		count++
	}
	if count >= exportRowLimit {
		// Never let a truncated export look complete.
		_ = cw.Write([]string{fmt.Sprintf("-- truncated at %d rows", exportRowLimit)})
	}
	cw.Flush()
	if err := cw.Error(); err != nil {
		return count, err
	}
	return count, buf.Flush()
}

// rowKey returns the columns that identify a row: the primary key, or a
// NOT NULL unique index when the table has no primary key.
func (s *Session) rowKey(ctx context.Context, db, table string, cols map[string]TableColumn) ([]string, string, error) {
	pk, err := s.primaryKey(ctx, db, table)
	if err != nil {
		return nil, "", err
	}
	if len(pk) > 0 {
		return pk, "", nil
	}
	rows, err := s.conn.QueryContext(ctx,
		`SELECT INDEX_NAME, COLUMN_NAME FROM information_schema.STATISTICS
		  WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND NON_UNIQUE=0 AND INDEX_NAME<>'PRIMARY'
		  ORDER BY INDEX_NAME, SEQ_IN_INDEX`, db, table)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	var order []string
	byName := map[string][]string{}
	for rows.Next() {
		var idx, col string
		if err := rows.Scan(&idx, &col); err != nil {
			return nil, "", err
		}
		if _, ok := byName[idx]; !ok {
			order = append(order, idx)
		}
		byName[idx] = append(byName[idx], col)
	}
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	for _, name := range order {
		key := byName[name]
		ok := len(key) > 0
		for _, c := range key {
			col, exists := cols[c]
			if !exists || col.Nullable {
				ok = false
				break
			}
		}
		if ok {
			return key, "表无主键，使用唯一键 " + strings.Join(key, ", ") + " 作为行标识", nil
		}
	}
	return nil, "该表没有主键，也没有 NOT NULL 唯一键，只能查看", nil
}

func columnMap(cols []TableColumn) map[string]TableColumn {
	out := make(map[string]TableColumn, len(cols))
	for _, c := range cols {
		out[c.Name] = c
	}
	return out
}

func buildWhere(cols map[string]TableColumn, filters []RowFilter) (string, []any, error) {
	if len(filters) == 0 {
		return "", nil, nil
	}
	args := make([]any, 0, len(filters))
	expr := ""
	active := 0
	for _, f := range filters {
		if f.Disabled {
			continue
		}
		if _, ok := cols[f.Column]; !ok {
			return "", nil, fmt.Errorf("unknown filter column %q", f.Column)
		}
		op := strings.ToLower(strings.TrimSpace(f.Op))
		ident := QuoteIdent(f.Column)
		var cond string
		switch op {
		case "=", "!=", ">", ">=", "<", "<=":
			cond = ident + " " + op + " ?"
			args = append(args, f.Value)
		case "like", "not like":
			cond = ident + " " + strings.ToUpper(op) + " ?"
			args = append(args, f.Value)
		case "contains":
			cond = ident + " LIKE ?"
			args = append(args, "%"+f.Value+"%")
		case "starts":
			cond = ident + " LIKE ?"
			args = append(args, f.Value+"%")
		case "ends":
			cond = ident + " LIKE ?"
			args = append(args, "%"+f.Value)
		case "in", "not in":
			values := f.Values
			if len(values) == 0 {
				values = splitFilterValues(f.Value)
			}
			if len(values) == 0 {
				return "", nil, fmt.Errorf("%s requires at least one value", op)
			}
			marks := make([]string, len(values))
			for j, v := range values {
				marks[j] = "?"
				args = append(args, v)
			}
			cond = ident + " " + strings.ToUpper(op) + " (" + strings.Join(marks, ", ") + ")"
		case "between", "not between":
			if strings.TrimSpace(f.Value) == "" || strings.TrimSpace(f.Value2) == "" {
				return "", nil, fmt.Errorf("%s requires two values", op)
			}
			cond = ident + " " + strings.ToUpper(op) + " ? AND ?"
			args = append(args, f.Value, f.Value2)
		case "is null":
			cond = ident + " IS NULL"
		case "is not null":
			cond = ident + " IS NOT NULL"
		default:
			return "", nil, fmt.Errorf("unsupported filter operator %q", f.Op)
		}
		if active == 0 {
			expr = "(" + cond + ")"
			active++
			continue
		}
		connector := strings.ToLower(strings.TrimSpace(f.Connector))
		if connector != "or" {
			connector = "and"
		}
		expr = "(" + expr + " " + strings.ToUpper(connector) + " (" + cond + "))"
		active++
	}
	if active == 0 {
		return "", nil, nil
	}
	return " WHERE " + expr, args, nil
}

func splitFilterValues(raw string) []string {
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if v := strings.TrimSpace(p); v != "" {
			out = append(out, v)
		}
	}
	return out
}

func buildOrder(cols map[string]TableColumn, pk []string, order []RowOrder) (string, error) {
	parts := make([]string, 0, len(order)+len(pk))
	for _, o := range order {
		if _, ok := cols[o.Column]; !ok {
			return "", fmt.Errorf("unknown order column %q", o.Column)
		}
		dir := " ASC"
		if o.Desc {
			dir = " DESC"
		}
		parts = append(parts, QuoteIdent(o.Column)+dir)
	}
	if len(parts) == 0 {
		for _, name := range pk {
			parts = append(parts, QuoteIdent(name)+" ASC")
		}
	}
	if len(parts) == 0 {
		return "", nil
	}
	return " ORDER BY " + strings.Join(parts, ", "), nil
}

func checkPK(pk []string, values map[string]*string) error {
	for _, name := range pk {
		if _, ok := values[name]; !ok {
			return fmt.Errorf("primary key column %q is missing", name)
		}
	}
	return nil
}

func nullableString(v *string) any {
	if v == nil {
		return nil
	}
	return *v
}

// ParseInt is a tiny helper shared by the HTTP layer.
func ParseInt(s string, fallback int) int {
	if n, err := strconv.Atoi(s); err == nil {
		return n
	}
	return fallback
}

var _ = sql.ErrNoRows
