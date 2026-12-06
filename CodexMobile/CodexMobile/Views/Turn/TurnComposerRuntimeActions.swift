// FILE: TurnComposerRuntimeActions.swift
// Purpose: Centralizes the composer runtime selection callbacks shared across nested views.
// Layer: View Helper
// Exports: TurnComposerRuntimeActions
// Depends on: CodexService, CodexServiceTier

import Foundation

struct TurnComposerRuntimeActions {
    let selectModel: (String) -> Void
    let selectAutomaticReasoning: () -> Void
    let selectReasoning: (String) -> Void
    let selectServiceTier: (CodexServiceTier?) -> Void

    static func resolve(codex: CodexService, agentProvider: String? = nil) -> TurnComposerRuntimeActions {
        if let agentProvider {
            return TurnComposerRuntimeActions(
                selectModel: { modelId in codex.setAgentModel(modelId, for: agentProvider) },
                selectAutomaticReasoning: { codex.setAgentReasoningEffort(nil, for: agentProvider) },
                selectReasoning: { effort in codex.setAgentReasoningEffort(effort, for: agentProvider) },
                selectServiceTier: { _ in }
            )
        }
        return TurnComposerRuntimeActions(
            selectModel: codex.setSelectedModelId,
            selectAutomaticReasoning: { codex.setSelectedReasoningEffort(nil) },
            selectReasoning: { effort in codex.setSelectedReasoningEffort(effort) },
            selectServiceTier: codex.setSelectedServiceTier
        )
    }
}
