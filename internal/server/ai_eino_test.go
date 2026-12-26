package server

import (
	"testing"

	"navmini/internal/ai"
	"navmini/internal/mysqlx"
)

func TestEinoDatabaseScope(t *testing.T) {
	req := aiChatRequest{Databases: []string{"demo_shop", "analytics"}, CurrentDatabase: "demo_shop"}
	if got, err := einoAllowedDatabase(req, ""); err != nil || got != "demo_shop" {
		t.Fatalf("default database = %q, %v", got, err)
	}
	if _, err := einoAllowedDatabase(req, "mysql"); err == nil {
		t.Fatal("outside database scope should be rejected")
	}
	if _, err := einoAllowedDatabase(aiChatRequest{Databases: nil, CurrentDatabase: "demo_shop"}, "another"); err == nil {
		t.Fatal("database should not be allowed outside the current database scope")
	}
}

func TestEinoTableScope(t *testing.T) {
	req := aiChatRequest{Tables: []string{"demo_shop.customers"}}
	if err := einoAllowedTable(req, "demo_shop", "customers"); err != nil {
		t.Fatal(err)
	}
	if err := einoAllowedTable(req, "demo_shop", "orders"); err == nil {
		t.Fatal("outside selected table scope should be rejected")
	}
	if err := einoAllowedTable(aiChatRequest{}, "demo_shop", "orders"); err != nil {
		t.Fatal(err)
	}
}

func TestEinoToolsEligibility(t *testing.T) {
	if einoToolsEligible(ai.ProviderProfile{Protocol: "openai-chat", APIKey: "k"}, "query", nil) {
		t.Fatal("nil session should not be eligible")
	}
	if einoToolsEligible(ai.ProviderProfile{Protocol: "openai-chat", APIKey: "k"}, "diagnose", &mysqlx.Session{}) {
		t.Fatal("diagnose mode should stay on the legacy path")
	}
	if einoToolsEligible(ai.ProviderProfile{Protocol: "anthropic-messages", APIKey: "k"}, "query", &mysqlx.Session{}) {
		t.Fatal("anthropic fallback should not use Eino yet")
	}
}

func TestEinoResultPayloadIsJSON(t *testing.T) {
	cols := []mysqlx.Column{{Name: "id"}, {Name: "name"}}
	payload := einoResultPayload([]mysqlx.ResultSet{{Columns: cols, Rows: [][]any{{1, "a"}}, RowCount: 1}})
	out, ok := payload["results"].([]map[string]any)
	if !ok || len(out) != 1 || len(out[0]["columns"].([]string)) != 2 {
		t.Fatalf("unexpected payload: %#v", payload)
	}
}
