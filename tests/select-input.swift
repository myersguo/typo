import Carbon
import Foundation

func inputID(_ source: TISInputSource) -> String? {
    guard let property = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) else { return nil }
    return Unmanaged<CFString>.fromOpaque(property).takeUnretainedValue() as String
}

let args = CommandLine.arguments
if args.count == 1 {
    if let id = inputID(TISCopyCurrentKeyboardInputSource().takeRetainedValue()) { print(id) }
} else {
    let sources = (TISCreateInputSourceList(nil, false)?.takeRetainedValue() as? [TISInputSource]) ?? []
    if args[1] == "--list" {
        for source in sources { if let id = inputID(source) { print(id) } }
        exit(0)
    }
    guard let source = sources.first(where: { inputID($0) == args[1] }) else {
        fputs("Input source is not enabled: \(args[1])\n", stderr)
        exit(2)
    }
    let result = TISSelectInputSource(source)
    guard result == noErr else {
        fputs("TISSelectInputSource failed: \(result)\n", stderr)
        exit(3)
    }
}
