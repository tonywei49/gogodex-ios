-- FILE: codex-refresh.applescript
-- Purpose: Forces a non-destructive route bounce inside Codex so the target thread remounts without killing runs.
--          The bounce goes through the new-thread route only (no settings page, no Finder), so the user sees one quick flip.
-- Layer: UI automation helper
-- Args: bundle id, app path fallback, optional target deep link

on run argv
  set bundleId to item 1 of argv
  set appPath to item 2 of argv
  set targetUrl to ""
  set newThreadUrl to "codex://threads/new"

  if (count of argv) is greater than or equal to 3 then
    set targetUrl to item 3 of argv
  end if

  -- Codex handles codex:// links while it is frontmost, so there is no need to bring
  -- Finder forward first; that only made the screen flash through Finder.
  if targetUrl is not "" and targetUrl is not newThreadUrl then
    my openCodexUrl(bundleId, appPath, newThreadUrl)
    delay 0.25
  end if

  if targetUrl is not "" then
    my openCodexUrl(bundleId, appPath, targetUrl)
  else
    my openCodexUrl(bundleId, appPath, "")
  end if

  delay 0.25
  if targetUrl is not "" then
    my openCodexUrl(bundleId, appPath, targetUrl)
  end if

  delay 0.2
  try
    tell application id bundleId to activate
  end try
end run

on openCodexUrl(bundleId, appPath, targetUrl)
  try
    if targetUrl is not "" then
      do shell script "open -b " & quoted form of bundleId & " " & quoted form of targetUrl
    else
      do shell script "open -b " & quoted form of bundleId
    end if
  on error
    if targetUrl is not "" then
      do shell script "open -a " & quoted form of appPath & " " & quoted form of targetUrl
    else
      do shell script "open -a " & quoted form of appPath
    end if
  end try
end openCodexUrl
