// FILE: ClaudeReadOnlyNoticeCard.swift
// Purpose: Replaces the composer on Claude Code conversations, which the phone can browse but not
//   continue yet, and says where to continue them.
// Layer: View Component
// Exports: ClaudeReadOnlyNoticeCard
// Depends on: SwiftUI, GlassAccessoryCard, AppFont

import SwiftUI

struct ClaudeReadOnlyNoticeCard: View {
    var body: some View {
        GlassAccessoryCard(onTap: {}) {
            Image(systemName: "eye")
                .font(AppFont.system(size: 11, weight: .semibold))
                .foregroundStyle(.secondary)
                .frame(width: 22, height: 22)
                .background(Color(.tertiarySystemFill), in: Circle())
        } header: {
            HStack(alignment: .center, spacing: 6) {
                Text("Claude Code")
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
                Text("Continue this chat in Claude Code on your Mac.")
                    .font(AppFont.subheadline(weight: .medium))
                    .foregroundStyle(.primary)
                    .multilineTextAlignment(.leading)

                Text("這個對話目前只能在手機上查看，請在 Mac 上的 Claude Code 繼續。")
                    .font(AppFont.caption())
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.leading)
            }
        } trailing: {
            EmptyView()
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Claude Code conversation, read-only on your phone")
    }
}
