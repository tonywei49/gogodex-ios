// FILE: CodexService+Antigravity.swift
// Purpose: Starts Antigravity CLI conversations through the bridge, which runs them with `agy acp`.
// Layer: Service Extension
// Exports: CodexService.startAntigravityThread
// Depends on: CodexService, CodexThreadStartProjectBinding

import Foundation

extension CodexService {
    // Asks the bridge for a new Antigravity conversation in a project folder on the Mac.
    func startAntigravityThread(projectPath: String) async throws -> CodexThread {
        guard isConnected else {
            throw CodexServiceError.invalidInput("Connect to runtime first.")
        }
        guard isInitialized else {
            throw CodexServiceError.invalidInput("Runtime is still initializing. Wait a moment and retry.")
        }
        guard let normalizedProjectPath = CodexThreadStartProjectBinding.normalizedProjectPath(projectPath) else {
            throw CodexServiceError.invalidInput("Choose a project folder for the Antigravity chat.")
        }

        let response = try await sendRequest(
            method: "thread/start",
            params: .object([
                "cwd": .string(normalizedProjectPath),
                "gogodexProvider": .string("antigravity"),
            ])
        )
        guard let threadValue = response.result?.objectValue?["thread"],
              let thread = decodeModel(CodexThread.self, from: threadValue) else {
            throw CodexServiceError.invalidResponse("thread/start response missing thread")
        }

        // A new conversation has no history to load, so the empty composer can show right away.
        resumedThreadIDs.insert(thread.id)
        hydratedThreadIDs.insert(thread.id)
        initialTurnsLoadedByThreadID.insert(thread.id)
        upsertThread(thread, treatAsServerState: true)
        activeThreadId = thread.id
        return thread
    }
}
