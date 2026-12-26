package ai

import (
	"context"
	"fmt"
	"strings"
	"time"

	einoopenai "github.com/cloudwego/eino-ext/components/model/openai"
	"github.com/cloudwego/eino/components/model"
)

// EinoToolsEligible reports whether the resolved provider can use the Eino
// tool-calling path. The OpenAI-compatible Chat Completions protocol is
// supported now; Anthropic Messages / OpenAI Responses keep the legacy path
// and can be added incrementally without changing this gate.
func EinoToolsEligible(p ProviderProfile) bool {
	return p.Protocol == "openai-chat" && strings.TrimSpace(p.APIKey) != ""
}

// NewEinoChatModel builds the Eino ToolCallingChatModel for a provider.
// It is intentionally a thin adapter: NavMini still resolves credentials,
// profile, model list and SQL safety rules itself.
func NewEinoChatModel(ctx context.Context, p ProviderProfile) (model.ToolCallingChatModel, error) {
	if !EinoToolsEligible(p) {
		return nil, fmt.Errorf("Eino 工具模式暂不支持协议 %q", p.Protocol)
	}
	base := strings.TrimRight(strings.TrimSpace(p.BaseURL), "/")
	base = strings.TrimSuffix(base, "/chat/completions")
	if base == "" {
		return nil, fmt.Errorf("Eino 模型缺少 Base URL")
	}
	maxTokens := 1800
	temperature := float32(0.2)
	cm, err := einoopenai.NewChatModel(ctx, &einoopenai.ChatModelConfig{
		APIKey:      p.APIKey,
		BaseURL:     base,
		Model:       p.Model,
		Timeout:     90 * time.Second,
		MaxTokens:   &maxTokens,
		Temperature: &temperature,
	})
	if err != nil {
		return nil, fmt.Errorf("初始化 Eino 模型失败: %w", err)
	}
	return cm, nil
}
