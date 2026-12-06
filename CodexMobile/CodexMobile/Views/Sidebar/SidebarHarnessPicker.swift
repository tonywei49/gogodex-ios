// FILE: SidebarHarnessPicker.swift
// Purpose: Lets the sidebar show one agent's conversations at a time (Codex, Claude Code or
//          Antigravity) and decides which agent a new chat starts with.
// Layer: View Component
// Exports: SidebarHarness, SidebarHarnessPicker
// Depends on: CodexThread

import SwiftUI

enum SidebarHarness: String, CaseIterable, Identifiable {
    case codex
    case claude
    case antigravity

    var id: String { rawValue }

    var title: String {
        switch self {
        case .codex: "Codex"
        case .claude: "Claude"
        case .antigravity: "Antigravity"
        }
    }

    // The bridge's provider name; Codex chats are the bridge's own and need none.
    var agentProvider: String? {
        switch self {
        case .codex: nil
        case .claude: "claude"
        case .antigravity: "antigravity"
        }
    }

    static func of(_ thread: CodexThread) -> SidebarHarness {
        if thread.isClaudeSession {
            return .claude
        }
        if thread.isAntigravitySession {
            return .antigravity
        }
        return .codex
    }

    // Codex is always offered; the others once the Mac has their conversations or can start them.
    static func available(in threads: [CodexThread], startableProviders: Set<String>) -> [SidebarHarness] {
        let present = Set(threads.map(SidebarHarness.of))
        return allCases.filter { harness in
            guard let provider = harness.agentProvider else { return true }
            return present.contains(harness) || startableProviders.contains(provider)
        }
    }
}

struct SidebarHarnessPicker: View {
    let harnesses: [SidebarHarness]
    @Binding var selection: SidebarHarness

    var body: some View {
        Picker("Agent", selection: $selection) {
            ForEach(harnesses) { harness in
                Text(harness.title).tag(harness)
            }
        }
        .pickerStyle(.segmented)
        .onChange(of: selection) { _, _ in
            HapticFeedback.shared.triggerImpactFeedback()
        }
    }
}

#Preview {
    SidebarHarnessPicker(harnesses: SidebarHarness.allCases, selection: .constant(.claude))
        .padding()
}
