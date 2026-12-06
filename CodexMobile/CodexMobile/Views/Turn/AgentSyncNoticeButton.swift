// FILE: AgentSyncNoticeButton.swift
// Purpose: The "!" toolbar button on Claude Code and Antigravity CLI conversations. It explains that
//          what the phone sends reaches the Mac only when the conversation is opened again there, and
//          gives the command that reopens it in Terminal.
// Layer: View Component
// Exports: AgentSyncNotice, AgentSyncNoticeButton
// Depends on: SwiftUI, UIKit, CodexThread, HapticFeedback, AppFont

import SwiftUI
import UIKit

struct AgentSyncNotice: Equatable {
    struct Point: Equatable {
        let english: String
        let chinese: String
    }

    let agentName: String
    let points: [Point]
    // Reopens the conversation in Terminal so it picks up the phone's messages.
    let resumeCommand: String?

    // Only conversations the phone can continue need it: read-only ones never change from the phone.
    init?(thread: CodexThread) {
        if thread.isClaudeSession, !thread.isReadOnlyClaudeSession {
            agentName = "Claude Code"
            points = [
                Point(
                    english: "Claude on the Mac doesn't refresh an open conversation. Open it again there to see what you sent from the phone.",
                    chinese: "Mac 上的 Claude 不會自動刷新已開啟的對話，要重新打開這個對話才看得到手機上的內容。"
                ),
                Point(
                    english: "A `claude` you started yourself in Terminal won't pick it up either. Quit it, then reopen the conversation:",
                    chinese: "在終端機自己開的 `claude` 也不會自動接上，請先關掉，再用下面的指令重新打開："
                ),
            ]
            resumeCommand = thread.claudeSessionId.map { sessionId in
                let resume = "claude --resume \(sessionId)"
                guard let path = thread.normalizedProjectPath else { return resume }
                return "cd \(Self.shellQuoted(path)) && \(resume)"
            }
        } else if thread.isAntigravitySession, !thread.isAntigravityDesktopSession {
            agentName = "Antigravity"
            points = [
                Point(
                    english: "An `agy` already open in Terminal doesn't see what you sent from the phone, and its next answer won't know about it. Quit it, then reopen the conversation:",
                    chinese: "終端機裡已經開著的 `agy` 看不到、也不知道手機上的內容，它接下來的回答會漏掉這段。請先關掉，再用下面的指令重新打開："
                ),
                Point(
                    english: "Nothing is lost or split: both sides stay in the same conversation.",
                    chinese: "內容不會遺失或分岔，兩邊的訊息都在同一個對話裡。"
                ),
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
                    Text(LocalizedStringKey(point.english))
                        .font(AppFont.subheadline())
                        .foregroundStyle(.primary)
                    Text(LocalizedStringKey(point.chinese))
                        .font(AppFont.caption())
                        .foregroundStyle(.secondary)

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
        notice.points.firstIndex { $0.english.hasSuffix(":") }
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
        .accessibilityLabel(didCopyCommand ? "Command copied" : "Copy command: \(command)")
    }
}
