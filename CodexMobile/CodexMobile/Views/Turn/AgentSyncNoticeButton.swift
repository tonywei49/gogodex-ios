// FILE: AgentSyncNoticeButton.swift
// Purpose: The "!" toolbar button on Claude Code and Antigravity CLI conversations. It explains that
//          what the phone sends reaches the Mac only when the conversation is opened again there, and
//          gives the command that reopens it in Terminal.
// Layer: View Component
// Exports: AgentSyncNotice, AgentSyncNoticeButton
// Depends on: SwiftUI, UIKit, CodexThread, HapticFeedback, AppFont, Localizable.strings

import SwiftUI
import UIKit

struct AgentSyncNotice: Equatable {
    let agentName: String
    // Localization keys (English text); each is shown in the app's language.
    let points: [String]
    // Reopens the conversation in Terminal so it picks up the phone's messages.
    let resumeCommand: String?

    // Only conversations the phone can continue need it: read-only ones never change from the phone.
    init?(thread: CodexThread) {
        if thread.isClaudeSession, !thread.isReadOnlyClaudeSession {
            agentName = "Claude Code"
            points = [
                "Claude on the Mac doesn't refresh an open conversation. Open it again there to see what you sent from the phone.",
                "A `claude` you started yourself in Terminal won't pick it up either. Quit it, then reopen the conversation:",
            ]
            resumeCommand = thread.claudeSessionId.map { sessionId in
                let resume = "claude --resume \(sessionId)"
                guard let path = thread.normalizedProjectPath else { return resume }
                return "cd \(Self.shellQuoted(path)) && \(resume)"
            }
        } else if thread.isAntigravitySession, !thread.isAntigravityDesktopSession {
            agentName = "Antigravity"
            points = [
                "An `agy` already open in Terminal doesn't see what you sent from the phone, and its next answer won't know about it. Quit it, then reopen the conversation:",
                "Nothing is lost or split: both sides stay in the same conversation.",
            ]
            resumeCommand = thread.antigravitySessionId.map { "agy -r \($0)" }
        } else {
            return nil
        }
    }

    private static func shellQuoted(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}

struct AgentSyncNoticeButton: View {
    let notice: AgentSyncNotice
    @State private var isShowingPopover = false
    @State private var didCopyCommand = false

    var body: some View {
        Button {
            HapticFeedback.shared.triggerImpactFeedback(style: .light)
            didCopyCommand = false
            isShowingPopover = true
        } label: {
            Image(systemName: "exclamationmark.circle")
                .font(AppFont.system(size: 15, weight: .medium))
                .foregroundStyle(.orange)
        }
        .accessibilityLabel("How phone messages reach \(notice.agentName) on your Mac")
        .popover(isPresented: $isShowingPopover) {
            popoverContent
                .presentationCompactAdaptation(.popover)
        }
    }

    private var popoverContent: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Seeing phone messages on your Mac")
                .font(AppFont.subheadline(weight: .semibold))
                .accessibilityAddTraits(.isHeader)

            ForEach(Array(notice.points.enumerated()), id: \.offset) { index, point in
                VStack(alignment: .leading, spacing: 4) {
                    Text(LocalizedStringKey(point))
                        .font(AppFont.subheadline())
                        .foregroundStyle(.primary)

                    // The command follows the point that asks for it (the first one that ends in ":").
                    if index == commandPointIndex, let command = notice.resumeCommand {
                        commandRow(command)
                            .padding(.top, 4)
                    }
                }
            }
        }
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .padding(16)
        .frame(width: 320, alignment: .leading)
    }

    private var commandPointIndex: Int? {
        notice.points.firstIndex { $0.hasSuffix(":") }
    }

    private func commandRow(_ command: String) -> some View {
        Button {
            UIPasteboard.general.string = command
            HapticFeedback.shared.triggerImpactFeedback(style: .light)
            didCopyCommand = true
        } label: {
            HStack(alignment: .top, spacing: 8) {
                Text(command)
                    .font(AppFont.mono(.caption))
                    .foregroundStyle(.primary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: didCopyCommand ? "checkmark" : "doc.on.doc")
                    .font(AppFont.caption(weight: .semibold))
                    .foregroundStyle(.secondary)
                    .contentTransition(.symbolEffect(.replace))
            }
            .padding(10)
            .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(didCopyCommand ? Text("Command copied") : Text("Copy command: \(command)"))
    }
}
