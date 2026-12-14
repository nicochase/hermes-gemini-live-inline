// Prints the active displays and on screen windows as JSON. core.py filters and labels them.
// Build: swiftc -O scripts/list_sources.swift -o bin/list-sources
import CoreGraphics
import Foundation

var count: UInt32 = 0
CGGetActiveDisplayList(0, nil, &count)
var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
CGGetActiveDisplayList(count, &ids, &count)

// The main display comes first, which matches the numbering of `screencapture -D`.
let displays: [[String: Any]] = ids.prefix(Int(count)).map { id in
    let bounds = CGDisplayBounds(id)
    return ["width": Int(bounds.width), "height": Int(bounds.height)]
}

let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
let infos = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []

// Front to back order. Titles are empty without the Screen Recording permission.
var windows: [[String: Any]] = []
for info in infos {
    guard let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
          let number = info[kCGWindowNumber as String] as? Int,
          let dict = info[kCGWindowBounds as String] as? NSDictionary,
          let bounds = CGRect(dictionaryRepresentation: dict as CFDictionary)
    else { continue }
    windows.append([
        "window_id": number,
        "layer": layer,
        "owner": info[kCGWindowOwnerName as String] as? String ?? "",
        "title": info[kCGWindowName as String] as? String ?? "",
        "alpha": info[kCGWindowAlpha as String] as? Double ?? 1.0,
        "x": Int(bounds.origin.x),
        "y": Int(bounds.origin.y),
        "width": Int(bounds.width),
        "height": Int(bounds.height),
    ])
}

let payload: [String: Any] = ["displays": displays, "windows": windows]
let data = try JSONSerialization.data(withJSONObject: payload)
FileHandle.standardOutput.write(data)
