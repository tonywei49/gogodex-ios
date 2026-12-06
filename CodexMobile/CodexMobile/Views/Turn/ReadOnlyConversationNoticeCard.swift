// FILE: ReadOnlyConversationNoticeCard.swift
// Purpose: Replaces the composer on conversations the phone can browse but not continue (Claude Code
//   chats, Antigravity desktop chats) and says where to continue them.
// Layer: View Component
// Exports: ReadOnlyConversationNoticeCard
// Depends on: SwiftUI, GlassAccessoryCard, AppFont

import SwiftUI

struct ReadOnlyConversationNoticeCard: View {
    let source: String
    let headline: String
    let detail: String

    static let claudeCode = ReadOnlyConversationNoticeCard(
        source: "Claude Code",
        headline: "Continue this chat in Claude Code on your Mac.",
        detail: "這個對話目前只能在手機上查看，請在 Mac 上的 Claude Code 繼續。"
    )

    static let antigravityDesktop = ReadOnlyConversationNoticeCard(
        source: "Antigravity",
        headline: "Google doesn't let other apps open Antigravity desktop chats yet. Continue it in Antigravity on your Mac.",
        detail: "這是 Antigravity 桌面 App 的對話，Google 目前不開放其他 App 開啟或接續，所以手機只能看到標題。用 Antigravity CLI（agy）開的對話可以在手機上繼續。"
    )

    var body: some View {
        GlassAccessoryCard(onTap: {}) {
            Image(systemName: "eye")
                .font(AppFont.system(size: 11, weight: .semibold))
                .foregroundStyle(.secondary)
                .frame(width: 22, height: 22)
                .background(Color(.tertiarySystemFill), in: Circle())
        } header: {
            HStack(alignment: .center, spacing: 6) {
                Text(source)
                    .font(AppFont.mono(.caption2))
                    .foregroundStyle(.secondary)

                Circle()
                    .fill(Color(.separator).opacity(0.6))
                    .frame(width: 3, height: 3)

                Text("Read-only")
                    .font(AppFont.caption(weight: .regular))
                    .foregroundStyle(.secondary)
            }
        } summary: {
            VStack(alignment: .leading, spacing: 4) {
                Text(headline)
                    .font(AppFont.subheadline(weight: .medium))
                    .foregroundStyle(.primary)
                    .multilineTextAlignment(.leading)

                Text(detail)
                    .font(AppFont.caption())
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.leading)
            }
        } trailing: {
            EmptyView()
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(source) conversation, read-only on your phone")
    }
}
