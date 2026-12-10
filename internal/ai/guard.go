package ai

import (
	"regexp"
	"strings"

	"navmini/internal/mysqlx"
)

// writeWordRe matches write keywords on word boundaries; a plain substring
// search used to fire on column names such as updated_at or deleted_at.
var writeWordRe = regexp.MustCompile(`(?i)\b(DELETE|UPDATE|INSERT|REPLACE)\b`)

// dangerousFnRe catches read-looking statements that can exfiltrate files or
// stall the server.
var dangerousFnRe = regexp.MustCompile(`(?i)\b(LOAD_FILE|SLEEP|BENCHMARK|GET_LOCK|RELEASE_LOCK|MASTER_POS_WAIT|WAIT_FOR_EXECUTED_GTID_SET)\s*\(`)

type Kind string

const (
	KindRead    Kind = "read"
	KindModify  Kind = "modify"
	KindDelete  Kind = "delete"
	KindBlocked Kind = "blocked"
)

func modeRank(mode string) int {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "delete":
		return 3
	case "modify":
		return 2
	default:
		return 1
	}
}

func kindRank(k Kind) int {
	switch k {
	case KindRead:
		return 1
	case KindModify:
		return 2
	case KindDelete:
		return 3
	default:
		return 99
	}
}

// Allowed reports whether a statement class may be executed under a mode.
func Allowed(k Kind, mode string) bool {
	if k == KindBlocked {
		return false
	}
	return kindRank(k) <= modeRank(mode)
}

// Classify is intentionally conservative: it works on the first keyword and a
// short list of forbidden clauses. Anything it cannot recognise is blocked.
func Classify(sql string) (Kind, string) {
	stmts := mysqlx.SplitStatements(sql)
	if len(stmts) != 1 {
		return KindBlocked, "只允许执行单条 SQL 语句"
	}
	stmt := strings.TrimSpace(stmts[0])
	body := stripLeadingComments(stmt)
	// Blank out literals and comments before keyword matching: a column named
	// updated_at, or the string 'delete', must not change the verdict.
	upper := strings.ToUpper(stripLiterals(body))
	word := strings.ToUpper(firstWord(body))

	switch word {
	case "SELECT", "SHOW", "DESC", "DESCRIBE", "EXPLAIN":
		if strings.Contains(upper, "INTO OUTFILE") || strings.Contains(upper, "INTO DUMPFILE") {
			return KindBlocked, "禁止导出文件（INTO OUTFILE / DUMPFILE）"
		}
		if word == "EXPLAIN" && strings.Contains(upper, "ANALYZE") {
			return KindBlocked, "禁止 EXPLAIN ANALYZE（会实际执行语句）"
		}
		if strings.Contains(upper, "FOR UPDATE") || strings.Contains(upper, "LOCK IN SHARE MODE") {
			return KindModify, "SELECT ... FOR UPDATE 会加锁，按修改权限处理"
		}
		if dangerousFnRe.MatchString(upper) {
			return KindBlocked, "禁止使用可读文件或阻塞服务器的函数（LOAD_FILE / SLEEP / BENCHMARK / GET_LOCK）"
		}
		return KindRead, ""
	case "WITH":
		if writeWordRe.MatchString(upper) {
			return KindBlocked, "WITH 中不允许包含写语句"
		}
		return KindRead, ""
	case "INSERT", "UPDATE", "REPLACE":
		return KindModify, ""
	case "DELETE":
		return KindDelete, ""
	case "CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME":
		return KindDelete, ""
	case "LOAD", "CALL", "SET", "USE", "GRANT", "REVOKE", "LOCK", "UNLOCK", "FLUSH", "KILL", "HANDLER", "PREPARE", "EXECUTE", "DEALLOCATE":
		return KindBlocked, "该语句类型禁止由 AI 执行"
	default:
		return KindBlocked, "无法识别的语句类型"
	}
}

// stripLiterals replaces string literals and comments with spaces so keyword
// scanning sees only real SQL tokens.
func stripLiterals(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	n := len(s)
	for i := 0; i < n; {
		c := s[i]
		switch {
		case c == '\'' || c == '"' || c == '`':
			q := c
			b.WriteByte(' ')
			i++
			for i < n {
				if s[i] == '\\' && q != '`' && i+1 < n {
					i += 2
					continue
				}
				if s[i] == q {
					if i+1 < n && s[i+1] == q {
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
			b.WriteByte(' ')
		case c == '#' || (c == '-' && i+1 < n && s[i+1] == '-'):
			for i < n && s[i] != '\n' {
				i++
			}
		case c == '/' && i+1 < n && s[i+1] == '*':
			i += 2
			for i+1 < n && !(s[i] == '*' && s[i+1] == '/') {
				i++
			}
			if i+1 < n {
				i += 2
			}
		default:
			b.WriteByte(c)
			i++
		}
	}
	return b.String()
}

func stripLeadingComments(s string) string {
	for {
		s = strings.TrimSpace(s)
		if strings.HasPrefix(s, "--") || strings.HasPrefix(s, "#") {
			if idx := strings.IndexByte(s, '\n'); idx >= 0 {
				s = s[idx+1:]
				continue
			}
			return ""
		}
		if strings.HasPrefix(s, "/*") {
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
		switch s[i] {
		case ' ', '\t', '\n', '\r', '(', ';':
			return s[:i]
		}
	}
	return s
}
