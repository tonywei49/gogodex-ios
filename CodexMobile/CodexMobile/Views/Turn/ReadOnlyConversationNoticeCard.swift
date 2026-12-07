// FILE: ReadOnlyConversationNoticeCard.swift
// Purpose: Replaces the composer on conversations the phone can browse but not continue (Claude Code
//   chats, Antigravity desktop chats) and says where to continue them.
// Layer: View Component
// Exports: ReadOnlyConversationNoticeCard
// Depends on: SwiftUI, GlassAccessoryCard, AppFont, Localizable.strings

import SwiftUI

struct ReadOnlyConversationNoticeCard: View {
    let source: String
    // Localization keys (English text); each is shown in the app's language.
    let headline: LocalizedStringKey
    let detail: LocalizedStringKey

    static let claudeCode = ReadOnlyConversationNoticeCard(
        source: "Claude Code",
        headline: "Continue this chat in Claude Code on your Mac.",
        detail: "You can read this chat on your phone, but it can only be continued on your Mac."
    )

    static let antigravityDesktop = ReadOnlyConversationNoticeCard(
        source: "Antigravity",
        headline: "Continue this chat in Antigravity on your Mac.",
        detail: "Google doesn't let other apps open Antigravity desktop chats yet, so the phone only sees the title. Chats started with the Antigravity CLI (agy) can be continued on the phone."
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
        .accessibilityLabel(Text("\(source) conversation, read-only on your phone"))
    }
}
