// FILE: CodexService+AgentModels.swift
// Purpose: Model and thinking-level choices for Claude Code and Antigravity chats. The bridge lists
//          each agent's own models (model/list with gogodexProvider); the choice is kept per agent,
//          apart from Codex's models, and sent with each turn.
// Layer: Service
// Exports: AgentModelSelection, CodexService agent model helpers
// Depends on: CodexService, CodexModelOption

import Foundation

struct AgentModelSelection: Codable, Equatable {
    var model: String?
    var effort: String?
}

extension CodexService {
    static let agentModelSelectionsDefaultsKey = "gogodex.agentModelSelections"

    static func loadAgentModelSelections(from defaults: UserDefaults) -> [String: AgentModelSelection] {
        guard let data = defaults.data(forKey: agentModelSelectionsDefaultsKey),
              let decoded = try? JSONDecoder().decode([String: AgentModelSelection].self, from: data) else {
            return [:]
        }
        return decoded
    }

    func agentModels(for provider: String) -> [CodexModelOption] {
        agentModelsByProvider[provider] ?? []
    }

    func isLoadingAgentModels(for provider: String) -> Bool {
        loadingAgentModelProviders.contains(provider)
    }

    // Asks the bridge for the agent's models. A bridge that predates agent model lists answers
    // with Codex's models and no provider; those are not offered.
    func loadAgentModels(for provider: String) async {
        guard isConnected, !loadingAgentModelProviders.contains(provider) else { return }
        loadingAgentModelProviders.insert(provider)
        defer { loadingAgentModelProviders.remove(provider) }
        do {
            let response = try await sendRequest(
                method: "model/list",
                params: .object(["gogodexProvider": .string(provider)])
            )
            let result = response.result?.objectValue
            guard result?["provider"]?.stringValue == provider else {
                agentModelsByProvider[provider] = []
                return
            }
            let items = result?["data"]?.arrayValue ?? []
            agentModelsByProvider[provider] = items.compactMap { decodeModel(CodexModelOption.self, from: $0) }
        } catch {
            debugRuntimeLog("model/list for \(provider) failed: \(error.localizedDescription)")
        }
    }

    func selectedAgentModelOption(for provider: String) -> CodexModelOption? {
        let models = agentModels(for: provider)
        if let chosen = agentModelSelections[provider]?.model,
           let model = models.first(where: { $0.id == chosen || $0.model == chosen }) {
            return model
        }
        return models.first(where: \.isDefault) ?? models.first
    }

    func agentReasoningEfforts(for provider: String) -> [String] {
        selectedAgentModelOption(for: provider)?.supportedReasoningEfforts.map(\.reasoningEffort) ?? []
    }

    // The picked thinking level, or the model's default when none was picked (or it is not offered).
    func effectiveAgentReasoningEffort(for provider: String) -> String? {
        guard let model = selectedAgentModelOption(for: provider) else { return nil }
        let supported = model.supportedReasoningEfforts.map(\.reasoningEffort)
        if let chosen = agentModelSelections[provider]?.effort, supported.contains(chosen) {
            return chosen
        }
        return model.defaultReasoningEffort ?? supported.first
    }

    func agentModelTitle(for provider: String) -> String {
        if let model = selectedAgentModelOption(for: provider) {
            return model.displayName
        }
        return provider == "antigravity" ? "Antigravity" : "Claude"
    }

    func setAgentModel(_ modelId: String, for provider: String) {
        var selection = agentModelSelections[provider] ?? AgentModelSelection()
        selection.model = modelId
        agentModelSelections[provider] = selection
        persistAgentModelSelections()
    }

    func setAgentReasoningEffort(_ effort: String?, for provider: String) {
        var selection = agentModelSelections[provider] ?? AgentModelSelection()
        selection.effort = effort
        agentModelSelections[provider] = selection
        persistAgentModelSelections()
    }

    private func persistAgentModelSelections() {
        if let data = try? JSONEncoder().encode(agentModelSelections) {
            defaults.set(data, forKey: Self.agentModelSelectionsDefaultsKey)
        }
    }
}
