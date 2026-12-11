import AppKit
import ApplicationServices
import Foundation

func readAX(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var result: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, attribute as CFString, &result) == .success
        ? result : nil
}

func walk(_ element: AXUIElement, depth: Int, _ match: (AXUIElement) -> Bool) -> AXUIElement? {
    if match(element) { return element }
    if depth == 0 { return nil }
    let children = readAX(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
    for child in children {
        if let found = walk(child, depth: depth - 1, match) { return found }
    }
    return nil
}

func text(_ element: AXUIElement, attributes: [String]) -> String {
    attributes.compactMap { readAX(element, $0) as? String }.joined(separator: " ")
}

@discardableResult
func eventually<T>(_ condition: () -> T?, timeout: Double = 8) -> T? {
    let until = ProcessInfo.processInfo.systemUptime + timeout
    repeat {
        if let found = condition() { return found }
        RunLoop.current.run(until: Date().addingTimeInterval(0.045))
    } while ProcessInfo.processInfo.systemUptime < until
    return nil
}

func keyboard(_ script: String, to pid: pid_t) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
    process.arguments = ["-e", """
    tell application "System Events"
        set frontmost of (first process whose unix id is \(pid)) to true
        \(script)
    end tell
    """]
    try process.run()
    process.waitUntilExit()
    if process.terminationStatus != 0 {
        throw NSError(domain: "System Events could not operate the release window", code: 6)
    }
}

func smoke() throws {
    let args = CommandLine.arguments
    let app = URL(fileURLWithPath: args[1]).standardizedFileURL
    let offline = args.contains("--offline")
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("typo-release-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let document = directory.appendingPathComponent("Release smoke.md")
    let example = "# Release Markdown Smoke\n\nThe file is local.\n"
    try example.write(to: document, atomically: true, encoding: .utf8)
    let options = NSWorkspace.OpenConfiguration()
    options.createsNewApplicationInstance = true
    let started = ProcessInfo.processInfo.systemUptime
    var application: NSRunningApplication?
    var failure: Error?
    var sandboxProcess: Process?
    if offline {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/sandbox-exec")
        process.arguments = ["-p", "(version 1)(allow default)(deny network-outbound)", app.appendingPathComponent("Contents/MacOS/typo").path, document.path]
        try process.run()
        sandboxProcess = process
        application = eventually({ NSRunningApplication(processIdentifier: process.processIdentifier) })
    } else {
        NSWorkspace.shared.open([document], withApplicationAt: app, configuration: options) { running, error in
            application = running
            failure = error
        }
    }
    defer {
        application?.forceTerminate()
        if let process = sandboxProcess, process.isRunning { process.terminate() }
    }
    guard let running = eventually({ application }) else {
        throw failure ?? NSError(domain: "Could not start release bundle", code: 1)
    }
    let pid = running.processIdentifier
    let ui = AXUIElementCreateApplication(pid)
    _ = running.activate()
    guard let area = eventually({
        walk(ui, depth: 13) {
            readAX($0, kAXRoleAttribute) as? String == kAXTextAreaRole &&
            text($0, attributes: [kAXValueAttribute]).contains("Release Markdown Smoke")
        }
    }) else {
        throw NSError(domain: "Release editor did not open the requested document", code: 2)
    }
    let elapsed = Int((ProcessInfo.processInfo.systemUptime - started) * 1000)
    guard eventually({
        walk(ui, depth: 13) {
            readAX($0, kAXRoleAttribute) as? String == "AXHeading" &&
            text($0, attributes: [kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute]).contains("Release Markdown Smoke")
        }
    }) != nil else {
        throw NSError(domain: "The release preview did not render the heading", code: 3)
    }
    AXUIElementSetAttributeValue(area, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    var position = CGPoint.zero
    if let value = readAX(area, kAXPositionAttribute), CFGetTypeID(value) == AXValueGetTypeID() {
        _ = AXValueGetValue(value as! AXValue, .cgPoint, &position)
    }
    guard position != .zero else {
        throw NSError(domain: "Could not find release editor coordinates", code: 5)
    }
    try keyboard("""
    delay 0.25
    click at {\(Int(position.x) + 35), \(Int(position.y) + 15)}
    key code 7 using shift down
    key code 49
    delay 0.25
    keystroke "s" using command down
    """, to: pid)
    if let saveButton = walk(ui, depth: 13, { element in
        readAX(element, kAXRoleAttribute) as? String == kAXButtonRole &&
        text(element, attributes: [kAXTitleAttribute, kAXDescriptionAttribute]).contains("Save document")
    }) {
        AXUIElementPerformAction(saveButton, kAXPressAction as CFString)
    }
    guard eventually({
        guard let bytes = try? String(contentsOf: document, encoding: .utf8), bytes != example else { return nil as String? }
        return bytes
    }) != nil else {
        throw NSError(domain: "Edited release document did not save", code: 4)
    }
    print("Release open/edit/preview/save passed. Editor ready: \(elapsed) ms. Process outbound sandbox: \(offline ? "yes" : "no").")
    print("Release smoke workspace: \(directory.path)")
}

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: release-smoke /path/to/typo.app [--offline]\n", stderr)
    exit(64)
}
guard AXIsProcessTrusted() else {
    fputs("Accessibility permission is required for the release smoke test.\n", stderr)
    exit(77)
}
do { try smoke() } catch {
    fputs("\(error)\n", stderr)
    exit(1)
}
