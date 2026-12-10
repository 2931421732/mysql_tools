package mysqlx

import (
	"strings"
	"testing"
)

// P0-8: types that carry a length or the UNSIGNED modifier must classify the
// same way as the bare type the driver returns for query results.
func TestBaseTypeDetection(t *testing.T) {
	cases := []struct {
		typ     string
		binary  bool
		numeric bool
	}{
		{"binary(16)", true, false},
		{"varbinary(255)", true, false},
		{"BINARY(16)", true, false},
		{"blob", true, false},
		{"longblob", true, false},
		{"geometry", true, false},
		{"decimal(10,2)", false, true},
		{"int unsigned", false, true},
		{"int(11) unsigned", false, true},
		{"bigint(20) zerofill", false, true},
		{"double(10,2)", false, true},
		{"varchar(20)", false, false},
		{"datetime", false, false},
		{"json", false, false},
	}
	for _, c := range cases {
		if got := isBinaryType(c.typ); got != c.binary {
			t.Errorf("isBinaryType(%q) = %v, want %v", c.typ, got, c.binary)
		}
		if got := isNumericType(c.typ); got != c.numeric {
			t.Errorf("isNumericType(%q) = %v, want %v", c.typ, got, c.numeric)
		}
	}
	if got := baseType("int(11) unsigned"); got != "INT" {
		t.Errorf("baseType = %q, want INT", got)
	}
}

// P0-2: the dump path hands raw bytes to sqlLiteral; they must be hex encoded
// instead of collapsing into an empty literal.
func TestSQLLiteralEncodesRawBinary(t *testing.T) {
	col := TableColumn{Name: "b", ColumnType: "blob", Binary: true}
	raw := string([]byte{0x00, 0xff, 0x10})
	if got := sqlLiteral(col, &raw); got != "0x00ff10" {
		t.Fatalf("raw bytes literal = %q, want 0x00ff10", got)
	}
	hexed := "0x00FF10"
	if got := sqlLiteral(col, &hexed); got != hexed {
		t.Fatalf("hex literal = %q, want %q", got, hexed)
	}
	if got := sqlLiteral(col, nil); got != "NULL" {
		t.Fatalf("nil literal = %q, want NULL", got)
	}
}

// P0-9: the previewed statement must use the same nesting as the statement
// the backend runs, so A OR B AND C becomes ((A OR B) AND C).
func TestEffectiveSQLParentheses(t *testing.T) {
	cols := map[string]TableColumn{
		"a": {Name: "a"},
		"b": {Name: "b"},
		"c": {Name: "c"},
	}
	filters := []RowFilter{
		{Column: "a", Op: "=", Value: "1"},
		{Column: "b", Op: "=", Value: "2"},
		{Column: "c", Op: "=", Value: "3", Connector: "or"},
	}
	where, args, err := buildWhere(cols, filters)
	if err != nil {
		t.Fatal(err)
	}
	sqlText := "SELECT * FROM `db`.`t`" + where + " LIMIT ? OFFSET ?"
	qargs := append(append([]any{}, args...), 10, 0)
	got := FormatSQL(sqlText, qargs)
	want := "(((`a` = '1') AND (`b` = '2')) OR (`c` = '3'))"
	if !strings.Contains(got, want) {
		t.Fatalf("effective SQL = %q, want it to contain %q", got, want)
	}
	if !strings.HasSuffix(got, "LIMIT 10 OFFSET 0") {
		t.Fatalf("effective SQL = %q, want LIMIT/OFFSET inlined", got)
	}
}
