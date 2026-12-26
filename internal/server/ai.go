package server

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"navmini/internal/ai"
	"navmini/internal/config"
	"navmini/internal/mysqlx"
)

func (s *Server) handleAIState(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.aiStatePayload())
}

func validAIBaseURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") {
		return fmt.Errorf("Base URL 必须是 http(s) 地址")
	}
	if u.Scheme == "http" && u.Hostname() != "127.0.0.1" && u.Hostname() != "localhost" {
		return fmt.Errorf("非本机地址必须使用 HTTPS")
	}
	return nil
}

func (s *Server) handleAIConfig(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Enabled     bool     `json:"enabled"`
		Provider    string   `json:"provider"`
		Source      string   `json:"source"`
		LocalPath   string   `json:"localPath"`
		BaseURL     string   `json:"baseURL"`
		Model       string   `json:"model"`
		Permission  string   `json:"permission"`
		Databases   []string `json:"databases"`
		AutoExplain bool     `json:"autoExplain"`
		APIKey      string   `json:"apiKey"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	base := strings.TrimSpace(req.BaseURL)
	if base == "" {
		base = "https://api.deepseek.com"
	}
	if err := validAIBaseURL(base); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	cfg := config.AIConfig{
		Enabled: req.Enabled, Provider: req.Provider, Source: req.Source, LocalPath: req.LocalPath,
		BaseURL: base, Model: req.Model, Permission: req.Permission,
		Databases: req.Databases, AutoExplain: req.AutoExplain,
	}
	if err := s.store.SaveAI(cfg, req.APIKey); err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, s.aiStatePayload())
}

func (s *Server) handleAITest(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Provider  string `json:"provider"`
		Source    string `json:"source"`
		LocalPath string `json:"localPath"`
		BaseURL   string `json:"baseURL"`
		Model     string `json:"model"`
		APIKey    string `json:"apiKey"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	cfg := s.store.GetAI()
	source := strings.ToLower(strings.TrimSpace(req.Source))
	if source == "" {
		source = cfg.Source
	}
	key := strings.TrimSpace(req.APIKey)
	if key == "" && source != "local" {
		key = s.store.AIKey()
	}
	profile, err := profileFromRequest(cfg, req.BaseURL, req.Model, key, req.Provider, source, req.LocalPath)
	if err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	if source != "local" {
		if err := validAIBaseURL(profile.BaseURL); err != nil {
			fail(w, http.StatusBadRequest, err)
			return
		}
	}
	if profile.APIKey == "" {
		fail(w, http.StatusBadRequest, fmt.Errorf("请先填写 API Key"))
		return
	}
	client := ai.NewProviderClient(profile)
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	started := time.Now()
	content, usage, err := client.Chat(ctx, []ai.Message{
		{Role: "system", Content: "严格返回 JSON：{\"ok\":true}"},
		{Role: "user", Content: "ping"},
	}, 0, 16)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "model": profile.Model, "provider": profile.Provider,
		"protocol": profile.Protocol, "latency": time.Since(started).Milliseconds(),
		"usage": usage, "reply": content,
	})
}

type aiChatRequest struct {
	Session         string       `json:"session"`
	Mode            string       `json:"mode"` // query | diagnose
	Databases       []string     `json:"databases"`
	Messages        []ai.Message `json:"messages"`
	CurrentDatabase string       `json:"currentDatabase"`
	SelectedTable   string       `json:"selectedTable"`
	SelectedRow     any          `json:"selectedRow"`
	Attachments     []string     `json:"attachments"`
	Tables          []string     `json:"tables"`
	EditorSQL       string       `json:"editorSQL"`
	SelectedSQL     string       `json:"selectedSQL"`
	LastError       string       `json:"lastError"`
}

func (s *Server) handleAIChat(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req aiChatRequest
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	var sess *mysqlx.Session
	if req.Session != "" {
		var ok bool
		sess, ok = sessionByID(s, w, req.Session)
		if !ok {
			return
		}
	}
	cfg := s.store.GetAI()
	if !cfg.Enabled {
		fail(w, http.StatusBadRequest, fmt.Errorf("AI 助手未启用"))
		return
	}
	profile, err := s.resolveAIProfile()
	if err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	if profile.APIKey == "" {
		fail(w, http.StatusBadRequest, fmt.Errorf("尚未配置 API Key"))
		return
	}
	if len(req.Messages) == 0 {
		fail(w, http.StatusBadRequest, fmt.Errorf("消息不能为空"))
		return
	}
	mode := normalizeAIMode(req.Mode)
	if sess == nil && len(req.Attachments) == 0 && mode != "diagnose" && req.EditorSQL == "" && req.LastError == "" {
		fail(w, http.StatusBadRequest, fmt.Errorf("请选择数据库会话、上传附件，或使用排障模式"))
		return
	}
	ctxInfo, err := s.buildAIContext(r.Context(), cfg, req, sess)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 100*time.Second)
	defer cancel()
	started := time.Now()
	einoEligible := einoToolsEligible(profile, mode, sess)
	usedEino := false
	var content string
	var usage ai.Usage
	// Internal NavMini tool mode: Eino ADK drives a bounded, read-only MySQL
	// evidence loop for the default OpenAI-compatible Chat protocol. If the
	// provider/proxy rejects tool calling (or any Eino error occurs), fall back
	// to the legacy JSON prompt path below.
	if einoEligible {
		if c, u, e8 := s.runEinoSQLAgent(ctx, profile, req, ctxInfo, sess); e8 == nil {
			content, usage, usedEino = c, u, true
		} else {
			log.Printf("eino sql agent unavailable, falling back to legacy prompt: %v", e8)
		}
	}
	client := ai.NewProviderClient(profile)
	legacySystem := ctxInfo.System
	if einoEligible {
		legacySystem = strings.TrimSuffix(legacySystem, "\n\n"+ai.ToolPrompt())
	}
	messages := []ai.Message{{Role: "system", Content: legacySystem}}
	messages = append(messages, ai.HistoryMessages(req.Messages)...)
	if !usedEino {
		content, usage, err = client.Chat(ctx, messages, 0.2, 1800)
		if err != nil {
			fail(w, http.StatusBadGateway, err)
			return
		}
	}
	reply := ai.ParseReply(content)
	// One controlled read-only inspection round: the model may ask for up to
	// two SELECTs (LIMIT 50), whose results are fed back before the final SQL.
	// Eino already has native tools, so this legacy round is only for the
	// legacy JSON path.
	if !usedEino && sess != nil && mode == "query" && reply.SQL == "" && len(reply.Inspect) > 0 && timeUntil(ctx) > 15*time.Second {
		probeText, used := runInspect(r.Context(), sess, req.CurrentDatabase, reply.Inspect)
		if used > 0 {
			messages = append(messages, ai.Message{Role: "assistant", Content: content})
			messages = append(messages, ai.Message{Role: "user", Content: "以下是只读探测结果（每条最多 50 行）。请基于这些结果生成最终 SQL，仍然只返回 JSON：\n" + probeText})
			content2, usage2, err2 := client.Chat(ctx, messages, 0.2, 1800)
			if err2 == nil {
				reply = ai.ParseReply(content2)
				usage.PromptTokens += usage2.PromptTokens
				usage.CompletionTokens += usage2.CompletionTokens
				usage.TotalTokens += usage2.TotalTokens
			}
		}
	}
	if sess == nil {
		reply.SQL = ""
		reply.Kind = ""
	} else {
		finalizeReply(r.Context(), sess, cfg, req.CurrentDatabase, &reply)
	}
	payload := map[string]any{
		"reply": reply.Reply, "sql": reply.SQL, "kind": string(reply.Kind),
		"risk": reply.Risk, "notes": reply.Notes, "blocked": reply.Blocked,
		"blockReason": reply.BlockReason, "warnings": reply.Warnings, "plan": reply.Plan,
		"usage": usage, "duration": time.Since(started).Milliseconds(),
		"provider": profile.Provider, "protocol": profile.Protocol,
		"mode": mode, "schemaTables": ctxInfo.SchemaTables, "schemaTruncated": ctxInfo.SchemaTruncated,
		"contextChars": aiChars(ctxInfo.System), "contextTokens": midTokens(ctxInfo.System),
	}

	engine := "legacy"
	if usedEino {
		engine = "eino"
	} else if einoEligible {
		engine = "legacy-fallback"
	}
	payload["engine"] = engine
	if reply.SQL != "" {
		// The execute endpoint accepts only SQL the model just produced: the
		// token binds this exact statement to the current 10-minute window.
		payload["sqlToken"] = s.signSQL(reply.SQL)
	}
	writeJSON(w, http.StatusOK, payload)
}

func finalizeReply(ctx context.Context, sess *mysqlx.Session, cfg config.AIConfig, db string, reply *ai.Reply) {
	reply.Kind = ""
	reply.Blocked = false
	reply.BlockReason = ""
	if reply.SQL == "" {
		return
	}
	kind, reason := ai.Classify(reply.SQL)
	reply.Kind = kind
	if !ai.Allowed(kind, cfg.Permission) {
		reply.Blocked = true
		reply.BlockReason = reason
		if reply.BlockReason == "" {
			reply.BlockReason = fmt.Sprintf("当前为 %s 权限，不能执行该语句", cfg.Permission)
		}
	}
	if cfg.AutoExplain && !reply.Blocked {
		if plan := explainPlan(ctx, sess, db, reply.SQL); len(plan) > 0 {
			reply.Plan = plan
			reply.Warnings = append(reply.Warnings, ai.ExplainSummary(plan)...)
		}
	}
}

var limitRe = regexp.MustCompile(`(?i)\blimit\s+\d+`)

func runInspect(ctx context.Context, sess *mysqlx.Session, db string, queries []string) (string, int) {
	var b strings.Builder
	used := 0
	for i, q := range queries {
		if i >= 2 {
			break
		}
		q = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(q), ";"))
		if q == "" {
			continue
		}
		if kind, _ := ai.Classify(q); kind != ai.KindRead {
			continue
		}
		if !limitRe.MatchString(q) {
			q += " LIMIT 50"
		}
		results, err := sess.Run(ctx, "", db, q, 50, 0)
		if err != nil {
			continue
		}
		used++
		b.WriteString("\n-- 探测 " + fmt.Sprint(used) + ": " + q + "\n")
		for _, rs := range results {
			if len(rs.Columns) == 0 {
				continue
			}
			names := make([]string, len(rs.Columns))
			for j, c := range rs.Columns {
				names[j] = c.Name
			}
			b.WriteString(strings.Join(names, " | ") + "\n")
			maxRows := len(rs.Rows)
			if maxRows > 20 {
				maxRows = 20
			}
			for _, row := range rs.Rows[:maxRows] {
				cells := make([]string, len(row))
				for j, v := range row {
					cell := "NULL"
					if v != nil {
						cell = fmt.Sprint(v)
						if len(cell) > 120 {
							cell = cell[:120] + "…"
						}
					}
					cells[j] = cell
				}
				b.WriteString(strings.Join(cells, " | ") + "\n")
			}
			if len(rs.Rows) > maxRows {
				b.WriteString("…\n")
			}
		}
		if b.Len() > 8000 {
			break
		}
	}
	return b.String(), used
}

func explainPlan(ctx context.Context, sess *mysqlx.Session, db, sql string) []ai.PlanRow {
	upper := strings.ToUpper(strings.TrimSpace(sql))
	if strings.HasPrefix(upper, "SHOW") || strings.HasPrefix(upper, "EXPLAIN") || strings.HasPrefix(upper, "DESC") {
		return nil
	}
	results, err := sess.Run(ctx, "", db, "EXPLAIN FORMAT=TRADITIONAL "+sql, 200, 0)
	if err != nil || len(results) == 0 {
		return nil
	}
	rs := results[0]
	if len(rs.Columns) == 0 {
		return nil
	}
	idx := map[string]int{}
	for i, c := range rs.Columns {
		idx[strings.ToLower(c.Name)] = i
	}
	get := func(row []any, name string) string {
		if i, ok := idx[name]; ok && i < len(row) && row[i] != nil {
			return fmt.Sprint(row[i])
		}
		return ""
	}
	plan := make([]ai.PlanRow, 0, len(rs.Rows))
	for _, row := range rs.Rows {
		plan = append(plan, ai.PlanRow{
			Table: get(row, "table"), Type: get(row, "type"), Key: get(row, "key"),
			Rows: get(row, "rows"), Extra: get(row, "extra"),
		})
	}
	return plan
}

func (s *Server) handleAIExecute(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Session   string `json:"session"`
		SQL       string `json:"sql"`
		SQLToken  string `json:"sqlToken"`
		Database  string `json:"database"`
		Confirmed bool   `json:"confirmed"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	var sess *mysqlx.Session
	if req.Session != "" {
		var ok bool
		sess, ok = sessionByID(s, w, req.Session)
		if !ok {
			return
		}
	}
	cfg := s.store.GetAI()
	if !cfg.Enabled {
		fail(w, http.StatusForbidden, fmt.Errorf("AI 助手未启用"))
		return
	}
	kind, reason := ai.Classify(req.SQL)
	if kind == ai.KindBlocked {
		fail(w, http.StatusForbidden, fmt.Errorf("AI 执行被拒绝：%s", reason))
		return
	}
	if !ai.Allowed(kind, cfg.Permission) {
		fail(w, http.StatusForbidden, fmt.Errorf("当前权限模式 %s 不允许执行 %s 语句", cfg.Permission, kind))
		return
	}
	if kind != ai.KindRead && !req.Confirmed {
		fail(w, http.StatusBadRequest, fmt.Errorf("写操作需要确认"))
		return
	}
	if req.SQLToken == "" || !s.verifySQLToken(req.SQL, req.SQLToken) {
		fail(w, http.StatusForbidden, fmt.Errorf("SQL 校验失败：请让助手重新生成后再执行"))
		return
	}
	if sess == nil {
		fail(w, http.StatusBadRequest, fmt.Errorf("session is required"))
		return
	}
	started := time.Now()
	results, runErr := sess.Run(r.Context(), "", req.Database, req.SQL, s.store.GetSettings().MaxRows, 0)
	elapsed := time.Since(started).Milliseconds()
	var rows int
	for _, rs := range results {
		rows += rs.RowCount
	}
	s.store.AddHistory(config.HistoryEntry{
		SQL: truncate(req.SQL, 4000), ConnName: sess.Conn.DisplayName(), Database: req.Database,
		Success: runErr == nil, Rows: rows, Millis: elapsed, Source: "ai",
	})
	payload := map[string]any{"results": results, "rows": rows, "kind": string(kind)}
	if runErr != nil {
		payload["error"] = runErr.Error()
	}
	writeJSON(w, http.StatusOK, payload)
}

// timeUntil reports the remaining budget of ctx, or zero when it has none.
func timeUntil(ctx context.Context) time.Duration {
	dl, ok := ctx.Deadline()
	if !ok {
		return time.Hour
	}
	return time.Until(dl)
}

// signSQL binds a generated statement to the current 10-minute window.
func (s *Server) signSQL(sql string) string {
	win := strconv.FormatInt(time.Now().Unix()/600, 10)
	sum := sha256.Sum256([]byte(s.token + "\x00" + sql + "\x00" + win))
	return hex.EncodeToString(sum[:])[:32]
}

// verifySQLToken accepts the current window and the previous one, so a card
// generated just before the boundary still executes.
func (s *Server) verifySQLToken(sql, token string) bool {
	now := time.Now().Unix() / 600
	for _, w := range []int64{now, now - 1} {
		win := strconv.FormatInt(w, 10)
		sum := sha256.Sum256([]byte(s.token + "\x00" + sql + "\x00" + win))
		want := hex.EncodeToString(sum[:])[:32]
		if subtle.ConstantTimeCompare([]byte(want), []byte(token)) == 1 {
			return true
		}
	}
	return false
}

func (s *Server) handleAIModels(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Provider  string `json:"provider"`
		Source    string `json:"source"`
		LocalPath string `json:"localPath"`
		BaseURL   string `json:"baseURL"`
		Model     string `json:"model"`
		APIKey    string `json:"apiKey"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	cfg := s.store.GetAI()
	source := strings.ToLower(strings.TrimSpace(req.Source))
	if source == "" {
		source = cfg.Source
	}
	key := strings.TrimSpace(req.APIKey)
	if key == "" && source != "local" {
		key = s.store.AIKey()
	}
	profile, err := profileFromRequest(cfg, req.BaseURL, req.Model, key, req.Provider, source, req.LocalPath)
	if err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	if source != "local" {
		if err := validAIBaseURL(profile.BaseURL); err != nil {
			fail(w, http.StatusBadRequest, err)
			return
		}
	}
	if profile.APIKey == "" {
		fail(w, http.StatusBadRequest, fmt.Errorf("请先填写 API Key"))
		return
	}
	client := ai.NewProviderClient(profile)
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	models, err := client.ListModels(ctx)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"models": models})
}

func (s *Server) handleAIDetect(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Provider  string `json:"provider"`
		LocalPath string `json:"localPath"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	profile, err := ai.DetectLocal(req.Provider, req.LocalPath)
	if err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "provider": profile.Provider, "protocol": profile.Protocol,
		"baseURL": profile.BaseURL, "model": profile.Model, "configPath": profile.ConfigPath,
		"hasKey": profile.APIKey != "", "authStyle": profile.AuthStyle,
	})
}
