package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"time"

	"github.com/cloudwego/eino/adk"
	"github.com/cloudwego/eino/components/tool"
	"github.com/cloudwego/eino/compose"
	"github.com/cloudwego/eino/schema"

	"navmini/internal/ai"
	"navmini/internal/mysqlx"
)

// einoToolRowLimit keeps model-visible evidence small and predictable. The
// model may call the tools again if it needs another slice.
const (
	einoToolRowLimit  = 30
	einoToolCellLimit = 240
	einoToolBudget    = 8
)

func einoToolsEligible(profile ai.ProviderProfile, mode string, sess *mysqlx.Session) bool {
	return sess != nil && mode == "query" && ai.EinoToolsEligible(profile)
}

// einoTool implements Eino's InvokableTool with a compact hand-written JSON
// schema. Errors are returned as JSON to the model so it can correct its call
// instead of aborting the whole conversation.
type einoTool struct {
	info   *schema.ToolInfo
	run    func(ctx context.Context, args json.RawMessage) (any, error)
	budget *atomic.Int32
}

func (t *einoTool) Info(context.Context) (*schema.ToolInfo, error) { return t.info, nil }

func (t *einoTool) InvokableRun(ctx context.Context, argumentsInJSON string, _ ...tool.Option) (string, error) {
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if t.budget != nil && t.budget.Add(1) > einoToolBudget {
		return `{"error":"工具调用次数已超过上限（8 次）"}`, nil
	}
	if strings.TrimSpace(argumentsInJSON) == "" {
		argumentsInJSON = "{}"
	}
	out, err := t.run(ctx, json.RawMessage(argumentsInJSON))
	if err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		payload, _ := json.Marshal(map[string]string{"error": err.Error()})
		return string(payload), nil
	}
	payload, err := json.Marshal(out)
	if err != nil {
		return "", err
	}
	if len(payload) > 12000 {
		payload, _ = json.Marshal(map[string]any{"truncated": true, "preview": string(payload[:12000])})
	}
	return string(payload), nil
}

func newEinoTool(name, desc string, params map[string]*schema.ParameterInfo, budget *atomic.Int32, run func(context.Context, json.RawMessage) (any, error)) *einoTool {
	return &einoTool{
		info: &schema.ToolInfo{Name: name, Desc: desc, ParamsOneOf: schema.NewParamsOneOfByParams(params)},
		run:  run, budget: budget,
	}
}

func einoAllowedDatabase(req aiChatRequest, provided string) (string, error) {
	db := strings.TrimSpace(provided)
	if db == "" {
		db = strings.TrimSpace(req.CurrentDatabase)
	}
	if db == "" && len(req.Databases) > 0 {
		db = strings.TrimSpace(req.Databases[0])
	}
	if db == "" {
		return "", errors.New("database is required（请先选择数据库）")
	}
	if len(req.Databases) > 0 {
		ok := false
		for _, d := range req.Databases {
			if d == db {
				ok = true
				break
			}
		}
		if !ok {
			return "", fmt.Errorf("database %q is outside the selected database scope", db)
		}
	} else if cur := strings.TrimSpace(req.CurrentDatabase); cur != "" && cur != db {
		return "", fmt.Errorf("database %q is outside the current database scope %q", db, cur)
	}
	return db, nil
}

func einoAllowedTable(req aiChatRequest, db, table string) error {
	if len(req.Tables) == 0 {
		return nil
	}
	ref := db + "." + table
	for _, t := range req.Tables {
		if t == ref {
			return nil
		}
	}
	return fmt.Errorf("table %q is outside the selected table scope", ref)
}

func einoCellString(v any, max int) string {
	if v == nil {
		return "NULL"
	}
	s := fmt.Sprint(v)
	if len(s) > max {
		s = s[:max] + "…"
	}
	return s
}

// einoResultPayload converts result sets to a small JSON-friendly shape.
func einoResultPayload(results []mysqlx.ResultSet) map[string]any {
	out := make([]map[string]any, 0, len(results))
	for ri, rs := range results {
		if ri >= 3 {
			break
		}
		cols := make([]string, len(rs.Columns))
		for i, c := range rs.Columns {
			cols[i] = c.Name
		}
		rows := make([][]string, 0, len(rs.Rows))
		for i, row := range rs.Rows {
			if i >= einoToolRowLimit {
				break
			}
			cells := make([]string, len(row))
			for j, v := range row {
				cells[j] = einoCellString(v, einoToolCellLimit)
			}
			rows = append(rows, cells)
		}
		item := map[string]any{
			"columns": cols, "rows": rows, "rowCount": rs.RowCount,
			"hasMore": rs.HasMore, "truncated": rs.Truncated,
		}
		if rs.Message != "" {
			item["message"] = rs.Message
		}
		out = append(out, item)
	}
	return map[string]any{"results": out}
}

func (s *Server) einoTools(req aiChatRequest, sess *mysqlx.Session) []tool.BaseTool {
	budget := &atomic.Int32{}
	makeTool := func(name, desc string, params map[string]*schema.ParameterInfo, run func(context.Context, json.RawMessage) (any, error)) tool.BaseTool {
		return newEinoTool(name, desc, params, budget, run)
	}

	describe := makeTool(
		"describe_table",
		"读取一张表的结构：列名、类型、NULL、默认值、主键、索引、外键和注释。用于确认字段后再写 SQL；不会读取表数据。",
		map[string]*schema.ParameterInfo{
			"database": {Type: schema.String, Desc: "数据库名，省略时使用当前数据库"},
			"table":    {Type: schema.String, Desc: "表名", Required: true},
		},
		func(ctx context.Context, raw json.RawMessage) (any, error) {
			var a struct{ Database, Table string }
			if err := json.Unmarshal(raw, &a); err != nil {
				return nil, fmt.Errorf("参数解析失败: %w", err)
			}
			db, err := einoAllowedDatabase(req, a.Database)
			if err != nil {
				return nil, err
			}
			table := strings.TrimSpace(a.Table)
			if table == "" {
				return nil, errors.New("table is required")
			}
			if err := einoAllowedTable(req, db, table); err != nil {
				return nil, err
			}
			tctx, cancel := context.WithTimeout(ctx, 15*time.Second)
			defer cancel()
			d, err := sess.TableDetail(tctx, db, table)
			if err != nil {
				return nil, err
			}
			cols := make([]map[string]any, 0, len(d.Columns))
			for _, c := range d.Columns {
				cols = append(cols, map[string]any{
					"name": c.Name, "type": c.ColumnType, "nullable": c.Nullable,
					"default": c.Default, "key": c.Key, "extra": c.Extra, "comment": c.Comment,
				})
			}
			return map[string]any{
				"database": d.Database, "table": d.Name, "type": d.Type,
				"engine": d.Engine, "comment": d.Comment, "rowsEstimate": d.Rows,
				"columns": cols, "indexes": d.Indexes, "foreignKeys": d.ForeignKeys,
				"empty": d.Empty,
			}, nil
		},
	)

	sample := makeTool(
		"sample_rows",
		"读取一张表的样本数据（最多 30 行），用于了解真实数据格式/分布。只允许读取。返回列名和行，不是完整表。",
		map[string]*schema.ParameterInfo{
			"database": {Type: schema.String, Desc: "数据库名，省略时使用当前数据库"},
			"table":    {Type: schema.String, Desc: "表名", Required: true},
			"limit":    {Type: schema.Integer, Desc: "最多返回行数，1~30，默认 10"},
		},
		func(ctx context.Context, raw json.RawMessage) (any, error) {
			var a struct {
				Database, Table string
				Limit           int
			}
			if err := json.Unmarshal(raw, &a); err != nil {
				return nil, fmt.Errorf("参数解析失败: %w", err)
			}
			db, err := einoAllowedDatabase(req, a.Database)
			if err != nil {
				return nil, err
			}
			table := strings.TrimSpace(a.Table)
			if table == "" {
				return nil, errors.New("table is required")
			}
			if err := einoAllowedTable(req, db, table); err != nil {
				return nil, err
			}
			limit := a.Limit
			if limit <= 0 {
				limit = 10
			}
			if limit > einoToolRowLimit {
				limit = einoToolRowLimit
			}
			tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			defer cancel()
			res, err := sess.Rows(tctx, mysqlx.RowsRequest{Database: db, Table: table, Limit: limit})
			if err != nil {
				return nil, err
			}
			rs := mysqlx.ResultSet{Columns: res.Columns, Rows: res.Rows, RowCount: len(res.Rows), HasMore: res.Truncated, Truncated: res.Truncated}
			return map[string]any{"database": db, "table": table, "limit": limit, "result": einoResultPayload([]mysqlx.ResultSet{rs})["results"]}, nil
		},
	)

	read := makeTool(
		"run_readonly_query",
		"执行单条只读 SQL（SELECT/SHOW/DESC/EXPLAIN/WITH）来探测数据；服务端自动限制最多 30 行，禁止写操作、文件读取、SLEEP 等。仅在需要真实数据验证假设时使用。",
		map[string]*schema.ParameterInfo{
			"database": {Type: schema.String, Desc: "数据库名，省略时使用当前数据库"},
			"sql":      {Type: schema.String, Desc: "单条只读 SQL；不要带写操作", Required: true},
		},
		func(ctx context.Context, raw json.RawMessage) (any, error) {
			var a struct{ Database, SQL string }
			if err := json.Unmarshal(raw, &a); err != nil {
				return nil, fmt.Errorf("参数解析失败: %w", err)
			}
			db, err := einoAllowedDatabase(req, a.Database)
			if err != nil {
				return nil, err
			}
			q := strings.TrimSpace(a.SQL)
			q = strings.TrimSuffix(q, ";")
			if q == "" {
				return nil, errors.New("sql is required")
			}
			kind, reason := ai.Classify(q)
			if kind != ai.KindRead {
				if reason == "" {
					reason = "只允许单条只读 SQL"
				}
				return nil, fmt.Errorf("只读工具拒绝该语句：%s", reason)
			}
			if !ai.Allowed(kind, "readonly") {
				return nil, errors.New("只读工具拒绝该语句")
			}
			upper := strings.ToUpper(strings.TrimSpace(q))
			if (strings.HasPrefix(upper, "SELECT") || strings.HasPrefix(upper, "WITH")) && !limitRe.MatchString(q) {
				q += " LIMIT 30"
			}
			tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			defer cancel()
			results, err := sess.Run(tctx, "", db, q, einoToolRowLimit, 0)
			if err != nil {
				return nil, err
			}
			return einoResultPayload(results), nil
		},
	)

	explain := makeTool(
		"explain_sql",
		"对一条只读 SQL 执行 EXPLAIN 并返回执行计划，用于判断索引使用和全表扫描。不会执行实际写操作。",
		map[string]*schema.ParameterInfo{
			"database": {Type: schema.String, Desc: "数据库名，省略时使用当前数据库"},
			"sql":      {Type: schema.String, Desc: "需要解释的只读 SQL", Required: true},
		},
		func(ctx context.Context, raw json.RawMessage) (any, error) {
			var a struct{ Database, SQL string }
			if err := json.Unmarshal(raw, &a); err != nil {
				return nil, fmt.Errorf("参数解析失败: %w", err)
			}
			db, err := einoAllowedDatabase(req, a.Database)
			if err != nil {
				return nil, err
			}
			q := strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(a.SQL), ";"))
			if q == "" {
				return nil, errors.New("sql is required")
			}
			kind, reason := ai.Classify(q)
			if kind != ai.KindRead {
				if reason == "" {
					reason = "只允许只读 SQL"
				}
				return nil, fmt.Errorf("explain 只支持只读 SQL：%s", reason)
			}
			tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			defer cancel()
			plan := explainPlan(tctx, sess, db, q)
			return map[string]any{"sql": q, "plan": plan}, nil
		},
	)
	return []tool.BaseTool{describe, sample, read, explain}
}

// runEinoSQLAgent runs the in-app, read-only Eino tool loop for one query-mode
// request. It returns the final model text (still parsed as NavMini Reply JSON)
// and aggregated token usage.
func (s *Server) runEinoSQLAgent(ctx context.Context, profile ai.ProviderProfile, req aiChatRequest, ctxInfo *aiContextResult, sess *mysqlx.Session) (string, ai.Usage, error) {
	cm, err := ai.NewEinoChatModel(ctx, profile)
	if err != nil {
		return "", ai.Usage{}, err
	}
	agent, err := adk.NewChatModelAgent(ctx, &adk.ChatModelAgentConfig{
		Name:        "navmini_sql_agent",
		Description: "Read-only MySQL investigation agent for NavMini",
		Instruction: ctxInfo.System,
		Model:       cm,
		ToolsConfig: adk.ToolsConfig{
			ToolsNodeConfig: compose.ToolsNodeConfig{
				Tools:               s.einoTools(req, sess),
				ExecuteSequentially: true,
			},
		},
		MaxIterations: 4,
	})
	if err != nil {
		return "", ai.Usage{}, fmt.Errorf("创建 Eino Agent 失败: %w", err)
	}
	runner := adk.NewRunner(ctx, adk.RunnerConfig{Agent: agent, EnableStreaming: false})
	msgs := make([]*schema.Message, 0, len(req.Messages))
	for _, m := range ai.HistoryMessages(req.Messages) {
		if m.Role == "assistant" {
			msgs = append(msgs, schema.AssistantMessage(m.Content, nil))
		} else {
			msgs = append(msgs, schema.UserMessage(m.Content))
		}
	}
	iter := runner.Run(ctx, msgs)
	final := ""
	var usage ai.Usage
	for {
		ev, ok := iter.Next()
		if !ok {
			break
		}
		if ev == nil {
			continue
		}
		if ev.Err != nil {
			return "", usage, ev.Err
		}
		if ev.Output == nil || ev.Output.MessageOutput == nil {
			continue
		}
		mv := ev.Output.MessageOutput
		if mv.Role != schema.Assistant {
			continue
		}
		msg, err := mv.GetMessage()
		if err != nil {
			return "", usage, err
		}
		if msg == nil {
			continue
		}
		if msg.ResponseMeta != nil && msg.ResponseMeta.Usage != nil {
			usage.PromptTokens += msg.ResponseMeta.Usage.PromptTokens
			usage.CompletionTokens += msg.ResponseMeta.Usage.CompletionTokens
			usage.TotalTokens += msg.ResponseMeta.Usage.TotalTokens
		}
		if strings.TrimSpace(msg.Content) != "" {
			final = msg.Content
		}
	}
	if strings.TrimSpace(final) == "" {
		return "", usage, errors.New("Eino Agent 没有返回最终回复")
	}
	return final, usage, nil
}
