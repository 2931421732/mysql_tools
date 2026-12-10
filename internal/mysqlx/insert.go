package mysqlx

import (
	"context"
	"fmt"
	"strings"
)

// RowError reports one skipped row during a batch import.
type RowError struct {
	Row int    `json:"row"`
	Err string `json:"error"`
}

// InsertResult summarises a batch import, including per-row failures.
type InsertResult struct {
	Inserted int64      `json:"inserted"`
	Failed   int        `json:"failed"`
	Errors   []RowError `json:"errors"`
}

// InsertRows inserts rows in bounded multi-row batches inside one transaction.
// Columns are validated against the live schema; generated columns are rejected.
func (s *Session) InsertRows(ctx context.Context, db, table string, columns []string, rows [][]any, batch int) (int64, error) {
	res, err := s.InsertRowsChecked(ctx, db, table, columns, rows, batch, false)
	if err != nil {
		return 0, err
	}
	return res.Inserted, nil
}

// InsertRowsChecked imports rows and, when continueOnError is set, keeps going
// after a bad row and reports it instead of rolling the whole import back.
// A failing batch is retried row by row so the error names the row.
func (s *Session) InsertRowsChecked(ctx context.Context, db, table string, columns []string, rows [][]any, batch int, continueOnError bool) (*InsertResult, error) {
	if len(columns) == 0 {
		return nil, fmt.Errorf("no columns selected")
	}
	result := &InsertResult{}
	if len(rows) == 0 {
		return result, nil
	}
	if batch <= 0 || batch > 1000 {
		batch = 250
	}
	s.runMu.Lock()
	defer s.runMu.Unlock()

	cols, err := s.columns(ctx, db, table)
	if err != nil {
		return nil, err
	}
	byName := columnMap(cols)
	for _, name := range columns {
		c, ok := byName[name]
		if !ok {
			return nil, fmt.Errorf("unknown column %q", name)
		}
		if c.Generated {
			return nil, fmt.Errorf("column %q is generated and cannot be imported", name)
		}
	}
	tx, err := s.conn.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	prefix := "INSERT INTO " + QuoteIdent(db) + "." + QuoteIdent(table) + " (" + quoteList(columns) + ") VALUES "
	for start := 0; start < len(rows); start += batch {
		end := start + batch
		if end > len(rows) {
			end = len(rows)
		}
		var b strings.Builder
		b.WriteString(prefix)
		args := make([]any, 0, (end-start)*len(columns))
		for i := start; i < end; i++ {
			if len(rows[i]) != len(columns) {
				return result, fmt.Errorf("row %d has %d values, expected %d", i+1, len(rows[i]), len(columns))
			}
			if i > start {
				b.WriteByte(',')
			}
			b.WriteByte('(')
			for j := range columns {
				if j > 0 {
					b.WriteByte(',')
				}
				b.WriteByte('?')
				args = append(args, rows[i][j])
			}
			b.WriteByte(')')
		}
		res, execErr := tx.ExecContext(ctx, b.String(), args...)
		if execErr == nil {
			n, _ := res.RowsAffected()
			result.Inserted += n
			continue
		}
		// One bad row poisons the batch; retry it row by row to name the cause.
		for i := start; i < end; i++ {
			single := prefix + "(" + strings.TrimSuffix(strings.Repeat("?,", len(columns)), ",") + ")"
			if _, rowErr := tx.ExecContext(ctx, single, rows[i]...); rowErr != nil {
				result.Failed++
				if len(result.Errors) < 20 {
					result.Errors = append(result.Errors, RowError{Row: i + 2, Err: rowErr.Error()})
				}
				if !continueOnError {
					return result, fmt.Errorf("第 %d 行导入失败：%w", i+2, rowErr)
				}
				continue
			}
			result.Inserted++
		}
	}
	if err := tx.Commit(); err != nil {
		return result, err
	}
	return result, nil
}

func quoteList(names []string) string {
	out := make([]string, len(names))
	for i, n := range names {
		out[i] = QuoteIdent(n)
	}
	return strings.Join(out, ",")
}
