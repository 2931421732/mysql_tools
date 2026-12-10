package server

import (
	"testing"

	"navmini/internal/config"
)

// P0-7: an exported connection must keep its SSH private key path and auth
// method when it is imported again.
func TestNCXRoundTripSSHKey(t *testing.T) {
	in := []config.Connection{{
		Name: "Shop", Host: "db.example.com", Port: 3306, User: "shop",
		Database: "shop", Charset: "utf8mb4", SSLMode: "preferred", Timeout: 10,
		SSH: config.SSHConfig{
			Enabled: true, Host: "bastion.example.com", Port: 2222,
			User: "deploy", Auth: "key", KeyPath: "/home/deploy/.ssh/id_ed25519",
		},
	}}
	xmlText, err := buildNCXXML(in, false)
	if err != nil {
		t.Fatal(err)
	}
	out, err := parseNCX([]byte(xmlText))
	if err != nil {
		t.Fatalf("parse exported NCX: %v", err)
	}
	if len(out) != 1 {
		t.Fatalf("got %d connections, want 1", len(out))
	}
	if out[0].SSH.KeyPath != in[0].SSH.KeyPath {
		t.Fatalf("SSH.KeyPath = %q, want %q", out[0].SSH.KeyPath, in[0].SSH.KeyPath)
	}
	if out[0].SSH.Auth != "key" {
		t.Fatalf("SSH.Auth = %q, want key", out[0].SSH.Auth)
	}
	if out[0].SSH.Port != 2222 || out[0].SSH.User != "deploy" {
		t.Fatalf("SSH = %#v", out[0].SSH)
	}
}
