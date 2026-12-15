// Floating call pill plus a click-through annotation layer over the shared screen or window.
// core.py drives it with newline-delimited JSON on stdin and reads JSON events from stdout.
// Build: swiftc -O -framework AppKit -framework CoreGraphics -framework QuartzCore -framework ApplicationServices scripts/screen_overlay.swift -o bin/screen-overlay
//
// Commands:  {"cmd":"state","bot_name":"Agent","phase":"listening","muted":false,"source":"display:1","sharing":true,"show_notch":true,
//             "control_enabled":false,"control_paused":false,"pause_on_mouse_move":false,
//             "pending_approval":{"id":"a1","summary":"Send email"}|null}
//            {"cmd":"annotate","source":"display:1","replace":true,"items":[{"kind":"circle","box":[ymin,xmin,ymax,xmax],"label":"Click here","color":"cyan","ttl_sec":0}]}
//            {"cmd":"action","action_id":"act-1","kind":"click|double_click|right_click|move|drag|scroll|type_text|hotkey|open_app",
//             "y":500,"x":500,"to_y":600,"to_x":700,"dx":0,"dy":-400,"text":"hello","keys":["cmd","l"],"app":"Safari",
//             "source":"display:1","label":"Click Search"}
//            {"cmd":"clear"}  {"cmd":"ping"}  {"cmd":"quit"}
// Events:    {"event":"ready"}  {"event":"annotated","count":N}  {"event":"cleared","count":0}
//            {"event":"action","action":"toggle_mute"|"clear_annotations"|"stop_call"}
//            {"event":"action","action":"pause_control"|"resume_control"|"user_took_control"|"emergency_stop"}
//            {"event":"action","action":"approve_action"|"deny_action","approval_id":"a1"}
//            {"event":"action_result","action_id":"act-1","ok":true,"kind":"click"}
//            {"event":"action_result","action_id":"act-1","ok":false,"code":"disabled|paused|no_accessibility|no_target|bad_request|failed","error":"..."}
// Coordinates in annotations and actions are normalized 0 to 1000 over the shared target, origin top left.
// The process exits on stdin EOF, on quit, and after 45 seconds without any command.
//
// Skydive safety: desktop control runs only while control_enabled is true and control_paused is false.
// Double Escape is always an emergency stop while control is enabled, including during approvals.
// Human pointer input pauses control only when pause_on_mouse_move is true (and not while answering
// an approval). With it false (tandem mode, the default) the human pointer monitor is not installed,
// and a click or scroll returns the user's pointer to where it was when it sat outside the target. A pause raised here holds until the parent confirms it with
// control_paused true or the user presses Resume, so a stale state heartbeat can never resume control.
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import QuartzCore

let idleLimit: TimeInterval = 45
let maxItems = 20
let notchHeight: CGFloat = 38
let notchMinWidth: CGFloat = 240
let notchMaxWidth: CGFloat = 340
let notchControlMaxWidth: CGFloat = 460
let approvalHeight: CGFloat = 34
let approvalGap: CGFloat = 6

/// Stamped on every synthetic CGEvent ("HERM") so the override monitors can tell them from the human.
let SYNTHETIC_TAG: Int64 = 0x4845524D
let syntheticGrace: TimeInterval = 0.28
let humanMoveThreshold: CGFloat = 16
let escapeDoubleTap: TimeInterval = 0.45
let tandemRestoreDelay: TimeInterval = 0.035
let cursorIdleFade: TimeInterval = 4
let cursorFadeDuration: TimeInterval = 0.4
let rippleDuration: TimeInterval = 0.4
let maxTypeLength = 2000

/// US ANSI virtual key codes for hotkeys.
let keyCodes: [String: UInt16] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12,
    "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23,
    "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34,
    "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
    ".": 47, "`": 50,
    "enter": 36, "return": 36, "tab": 48, "space": 49, "esc": 53, "escape": 53,
    "backspace": 51, "delete": 51, "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116,
    "pagedown": 121, "left": 123, "right": 124, "down": 125, "up": 126,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101,
    "f10": 109, "f11": 103, "f12": 111,
]

func modifierKey(_ name: String) -> (CGEventFlags, CGKeyCode)? {
    switch name {
    case "cmd", "command", "meta": return (.maskCommand, 55)
    case "ctrl", "control": return (.maskControl, 59)
    case "alt", "option", "opt": return (.maskAlternate, 58)
    case "shift": return (.maskShift, 56)
    default: return nil
    }
}

let paletteHex: [String: UInt32] = [
    "cyan": 0x38bdf8, "emerald": 0x34d399, "amber": 0xfbbf24,
    "rose": 0xfb7185, "violet": 0xa78bfa, "white": 0xf8fafc,
]

func rgb(_ hex: UInt32, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255,
            blue: CGFloat(hex & 0xff) / 255, alpha: alpha)
}

func colorHex(_ value: Any?) -> UInt32 {
    guard let name = (value as? String)?.trimmingCharacters(in: .whitespaces).lowercased(), !name.isEmpty
    else { return paletteHex["cyan"]! }
    if let hex = paletteHex[name] { return hex }
    let digits = name.hasPrefix("#") ? String(name.dropFirst()) : name
    if digits.count == 6, let hex = UInt32(digits, radix: 16) { return hex }
    return paletteHex["cyan"]!
}

func numbers(_ value: Any?) -> [Double]? {
    guard let array = value as? [Any] else { return nil }
    let out = array.compactMap { ($0 as? NSNumber)?.doubleValue }
    return out.count == array.count && out.allSatisfy({ $0.isFinite }) ? out : nil
}

func clamp1000(_ v: Double) -> Double { min(1000, max(0, v)) }

func emit(_ line: String) {
    try? FileHandle.standardOutput.write(contentsOf: Data((line + "\n").utf8))
}

func emitJSON(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]),
          let line = String(data: data, encoding: .utf8)
    else { return }
    emit(line)
}

func truncated(_ text: String, _ limit: Int) -> String {
    text.count > limit ? String(text.prefix(limit - 1)) + "…" : text
}

// MARK: Geometry

func activeDisplays() -> [CGDirectDisplayID] {
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [CGMainDisplayID()] }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [CGMainDisplayID()] }
    return Array(ids.prefix(Int(count)))
}

/// CoreGraphics global rect (origin top left of the main display, +Y down) to AppKit global rect
/// (origin bottom left of the main display, +Y up). Holds for displays on any side of the main one.
func cocoaRect(fromCG r: CGRect) -> NSRect {
    let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
    return NSRect(x: r.origin.x, y: primaryHeight - (r.origin.y + r.height), width: r.width, height: r.height)
}

func windowBounds(_ wid: CGWindowID) -> CGRect? {
    guard let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], wid) as? [[String: Any]],
          let info = list.first(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == wid })
    else { return nil }
    if let onscreen = info[kCGWindowIsOnscreen as String] as? Bool, !onscreen { return nil }
    guard let dict = info[kCGWindowBounds as String] as? NSDictionary,
          let rect = CGRect(dictionaryRepresentation: dict as CFDictionary),
          rect.width >= 2, rect.height >= 2
    else { return nil }
    return rect
}

func screenNumber(_ screen: NSScreen) -> CGDirectDisplayID? {
    (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
}

func clampPoint(_ p: CGPoint, _ area: CGRect) -> CGPoint {
    CGPoint(x: min(max(p.x, area.minX), area.maxX), y: min(max(p.y, area.minY), area.maxY))
}

func clampRect(_ r: CGRect, _ area: CGRect) -> CGRect {
    CGRect(x: min(max(r.minX, area.minX), max(area.minX, area.maxX - r.width)),
           y: min(max(r.minY, area.minY), max(area.minY, area.maxY - r.height)),
           width: r.width, height: r.height)
}

func distance(_ a: CGPoint, _ b: CGPoint) -> CGFloat { hypot(a.x - b.x, a.y - b.y) }

// MARK: Annotation model

enum Kind: String { case spotlight, box, circle, arrow, label }

struct Annotation {
    var kind: Kind
    var box: [Double]?      // ymin, xmin, ymax, xmax
    var from: [Double]?     // y, x
    var to: [Double]?       // y, x
    var label: String?
    var color: UInt32
    var expires: TimeInterval?

    static func parse(_ raw: [String: Any], now: TimeInterval) -> Annotation? {
        var box = numbers(raw["box"]).flatMap { $0.count == 4 ? $0.map(clamp1000) : nil }
        if let b = box { box = [min(b[0], b[2]), min(b[1], b[3]), max(b[0], b[2]), max(b[1], b[3])] }
        let from = numbers(raw["from"]).flatMap { $0.count == 2 ? $0.map(clamp1000) : nil }
        let to = numbers(raw["to"]).flatMap { $0.count == 2 ? $0.map(clamp1000) : nil }
        var text = (raw["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let t = text, t.isEmpty { text = nil }
        if let t = text, t.count > 160 { text = String(t.prefix(159)) + "…" }
        var kind = Kind(rawValue: ((raw["kind"] as? String) ?? "").lowercased())
        if kind == nil { kind = box != nil ? .box : (text != nil ? .label : nil) }
        guard let kind else { return nil }
        switch kind {
        case .spotlight, .box, .circle: if box == nil { return nil }
        case .arrow: if to == nil && box == nil { return nil }
        case .label: if text == nil { return nil }
        }
        var expires: TimeInterval?
        if let ttl = (raw["ttl_sec"] as? NSNumber)?.doubleValue, ttl.isFinite, ttl > 0 { expires = now + ttl }
        return Annotation(kind: kind, box: box, from: from, to: to, label: text,
                          color: colorHex(raw["color"]), expires: expires)
    }
}

// MARK: Panels

final class OverlayPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class PillButton: NSButton {
    var onClick: (() -> Void)?
    var baseColor = NSColor(white: 1, alpha: 0.09) { didSet { refresh() } }
    var hoverColor = NSColor(white: 1, alpha: 0.2) { didSet { refresh() } }
    private var hovering = false

    init(symbol: String, fallback: String, tooltip: String) {
        super.init(frame: NSRect(x: 0, y: 0, width: 28, height: 28))
        isBordered = false
        setButtonType(.momentaryChange)
        focusRingType = .none
        refusesFirstResponder = true
        wantsLayer = true
        layer?.cornerRadius = 14
        imagePosition = .imageOnly
        toolTip = tooltip
        setSymbol(symbol, fallback: fallback)
        target = self
        action = #selector(fire)
        refresh()
    }

    required init?(coder: NSCoder) { nil }

    func setSymbol(_ name: String, fallback: String) {
        let config = NSImage.SymbolConfiguration(pointSize: 12, weight: .semibold)
        let image = NSImage(systemSymbolName: name, accessibilityDescription: toolTip)
            ?? NSImage(systemSymbolName: fallback, accessibilityDescription: toolTip)
        self.image = image?.withSymbolConfiguration(config)
        setAccessibilityLabel(toolTip)
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                                       owner: self, userInfo: nil))
    }

    override func mouseEntered(with event: NSEvent) { hovering = true; refresh() }
    override func mouseExited(with event: NSEvent) { hovering = false; refresh() }

    override func layout() {
        super.layout()
        layer?.cornerRadius = bounds.height / 2
    }

    private func refresh() { layer?.backgroundColor = (hovering ? hoverColor : baseColor).cgColor }

    @objc private func fire() { onClick?() }
}

enum ControlMode: Equatable {
    case off
    case active
    case paused(String)  // short reason note, may be empty
}

final class NotchView: NSView {
    let dot = CALayer()
    let halo = CALayer()
    let label = NSTextField(labelWithString: "")
    let clearButton = PillButton(symbol: "eraser.fill", fallback: "sparkles", tooltip: "Clear drawings")
    let controlButton = PillButton(symbol: "pause.fill", fallback: "pause", tooltip: "Pause control")
    let muteButton = PillButton(symbol: "mic.fill", fallback: "mic", tooltip: "Mute")
    let endButton = PillButton(symbol: "phone.down.fill", fallback: "xmark", tooltip: "End call")
    private var pulsing = false

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = rgb(0x0f1117, 0.94).cgColor
        layer?.borderColor = NSColor(white: 1, alpha: 0.14).cgColor
        layer?.borderWidth = 1
        layer?.cornerRadius = notchHeight / 2
        layer?.masksToBounds = false
        for l in [halo, dot] {
            l.bounds = CGRect(x: 0, y: 0, width: 8, height: 8)
            l.cornerRadius = 4
            layer?.addSublayer(l)
        }
        label.lineBreakMode = .byTruncatingTail
        label.maximumNumberOfLines = 1
        label.cell?.truncatesLastVisibleLine = true
        addSubview(label)
        endButton.baseColor = rgb(0xef4444, 0.88)
        endButton.hoverColor = rgb(0xef4444, 1)
        endButton.contentTintColor = .white
        muteButton.contentTintColor = NSColor(white: 1, alpha: 0.92)
        clearButton.contentTintColor = NSColor(white: 1, alpha: 0.92)
        controlButton.isHidden = true
        [clearButton, controlButton, muteButton, endButton].forEach(addSubview)
    }

    required init?(coder: NSCoder) { nil }

    override var mouseDownCanMoveWindow: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    /// Applies the content and returns the pill width it wants.
    func configure(name: String, phase: String, color: UInt32, pulse: Bool, muted: Bool, count: Int,
                   control: ControlMode = .off) -> CGFloat {
        let shortName = name.count > 14 ? String(name.prefix(13)) + "…" : name
        let separator: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 12.5, weight: .regular), .foregroundColor: NSColor(white: 1, alpha: 0.45)]
        let text = NSMutableAttributedString(string: shortName, attributes: [
            .font: NSFont.systemFont(ofSize: 12.5, weight: .bold), .foregroundColor: NSColor.white])
        text.append(NSAttributedString(string: " · ", attributes: separator))
        text.append(NSAttributedString(string: phase, attributes: [
            .font: NSFont.systemFont(ofSize: 12.5, weight: .medium), .foregroundColor: NSColor(white: 1, alpha: 0.8)]))
        switch control {
        case .off: break
        case .active:
            text.append(NSAttributedString(string: " · ", attributes: separator))
            text.append(NSAttributedString(string: "● Controlling", attributes: [
                .font: NSFont.systemFont(ofSize: 12.5, weight: .semibold), .foregroundColor: rgb(0x38bdf8)]))
        case .paused(let note):
            text.append(NSAttributedString(string: " · ", attributes: separator))
            text.append(NSAttributedString(string: note.isEmpty ? "Paused" : "Paused · \(note)", attributes: [
                .font: NSFont.systemFont(ofSize: 12.5, weight: .semibold), .foregroundColor: rgb(0xfbbf24)]))
        }
        label.attributedStringValue = text

        controlButton.isHidden = control == .off
        if control == .active {
            controlButton.setSymbol("pause.fill", fallback: "pause")
            controlButton.toolTip = "Pause control"
            controlButton.contentTintColor = rgb(0x38bdf8)
            controlButton.baseColor = rgb(0x38bdf8, 0.2)
            controlButton.hoverColor = rgb(0x38bdf8, 0.36)
        } else if control != .off {
            controlButton.setSymbol("play.fill", fallback: "play")
            controlButton.toolTip = "Resume control"
            controlButton.contentTintColor = rgb(0xfbbf24)
            controlButton.baseColor = rgb(0xfbbf24, 0.22)
            controlButton.hoverColor = rgb(0xfbbf24, 0.4)
        }
        controlButton.setAccessibilityLabel(controlButton.toolTip)

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        dot.backgroundColor = rgb(color).cgColor
        halo.backgroundColor = rgb(color, 0.55).cgColor
        CATransaction.commit()
        setPulse(pulse)

        muteButton.setSymbol(muted ? "mic.slash.fill" : "mic.fill", fallback: muted ? "mic.slash" : "mic")
        muteButton.toolTip = muted ? "Unmute" : "Mute"
        muteButton.setAccessibilityLabel(muteButton.toolTip)
        muteButton.contentTintColor = muted ? rgb(0xfca5a5) : NSColor(white: 1, alpha: 0.92)
        muteButton.baseColor = muted ? rgb(0xef4444, 0.28) : NSColor(white: 1, alpha: 0.09)
        muteButton.hoverColor = muted ? rgb(0xef4444, 0.42) : NSColor(white: 1, alpha: 0.2)

        clearButton.isHidden = count <= 0
        if count > 0 {
            clearButton.imagePosition = .imageLeading
            clearButton.attributedTitle = NSAttributedString(string: "\(count)", attributes: [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold),
                .foregroundColor: NSColor(white: 1, alpha: 0.92)])
        }
        clearButton.toolTip = count == 1 ? "Clear 1 drawing" : "Clear \(count) drawings"

        let labelWidth = ceil(label.attributedStringValue.size().width) + 4
        let total = 31 + labelWidth + 12 + buttonsWidth() + 5
        return min(control == .off ? notchMaxWidth : notchControlMaxWidth, max(notchMinWidth, total))
    }

    private func clearWidth() -> CGFloat {
        guard !clearButton.isHidden else { return 0 }
        return max(28, ceil(clearButton.attributedTitle.size().width) + 36)
    }

    private func buttonsWidth() -> CGFloat {
        let clear = clearWidth()
        return 28 + 5 + 28 + (controlButton.isHidden ? 0 : 28 + 5) + (clear > 0 ? clear + 5 : 0)
    }

    override func layout() {
        super.layout()
        let h = bounds.height, size: CGFloat = 28, y = (h - size) / 2
        var x = bounds.width - 5 - size
        endButton.frame = NSRect(x: x, y: y, width: size, height: size)
        x -= 5 + size
        muteButton.frame = NSRect(x: x, y: y, width: size, height: size)
        if !controlButton.isHidden {
            x -= 5 + size
            controlButton.frame = NSRect(x: x, y: y, width: size, height: size)
        }
        let clear = clearWidth()
        if clear > 0 {
            x -= 5 + clear
            clearButton.frame = NSRect(x: x, y: y, width: clear, height: size)
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        dot.position = CGPoint(x: 18, y: h / 2)
        halo.position = dot.position
        CATransaction.commit()
        let labelHeight = ceil(label.intrinsicContentSize.height)
        label.frame = NSRect(x: 31, y: (h - labelHeight) / 2, width: max(20, x - 12 - 31), height: labelHeight)
    }

    private func setPulse(_ on: Bool) {
        guard on != pulsing else { return }
        pulsing = on
        dot.removeAllAnimations()
        halo.removeAllAnimations()
        guard on else { halo.opacity = 0; return }
        let breathe = CABasicAnimation(keyPath: "opacity")
        breathe.fromValue = 1
        breathe.toValue = 0.55
        breathe.duration = 0.75
        breathe.autoreverses = true
        breathe.repeatCount = .infinity
        breathe.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        dot.add(breathe, forKey: "pulse")
        let grow = CABasicAnimation(keyPath: "transform.scale")
        grow.fromValue = 1
        grow.toValue = 2.6
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.7
        fade.toValue = 0
        let ring = CAAnimationGroup()
        ring.animations = [grow, fade]
        ring.duration = 1.4
        ring.repeatCount = .infinity
        ring.timingFunction = CAMediaTimingFunction(name: .easeOut)
        halo.opacity = 0
        halo.add(ring, forKey: "pulse")
    }
}

/// Compact strip attached under the pill while an action waits for the user's go.
final class ApprovalView: NSView {
    let label = NSTextField(labelWithString: "")
    let allowButton = PillButton(symbol: "checkmark", fallback: "checkmark.circle", tooltip: "Allow")
    let denyButton = PillButton(symbol: "xmark", fallback: "xmark.circle", tooltip: "Deny")

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = rgb(0x0f1117, 0.95).cgColor
        layer?.borderColor = rgb(0xfbbf24, 0.45).cgColor
        layer?.borderWidth = 1
        layer?.cornerRadius = approvalHeight / 2
        label.lineBreakMode = .byTruncatingTail
        label.maximumNumberOfLines = 1
        label.cell?.truncatesLastVisibleLine = true
        addSubview(label)
        style(allowButton, title: "Allow", color: 0x10b981)
        style(denyButton, title: "Deny", color: 0xf43f5e)
        [allowButton, denyButton].forEach(addSubview)
    }

    required init?(coder: NSCoder) { nil }

    override var mouseDownCanMoveWindow: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private func style(_ button: PillButton, title: String, color: UInt32) {
        button.imagePosition = .imageLeading
        button.contentTintColor = .white
        button.baseColor = rgb(color, 0.86)
        button.hoverColor = rgb(color, 1)
        button.attributedTitle = NSAttributedString(string: title, attributes: [
            .font: NSFont.systemFont(ofSize: 11.5, weight: .semibold), .foregroundColor: NSColor.white])
    }

    private func buttonWidth(_ button: PillButton) -> CGFloat { ceil(button.attributedTitle.size().width) + 38 }

    /// Applies the summary and returns the strip width it wants.
    func configure(summary: String) -> CGFloat {
        let text = NSMutableAttributedString(string: "Approve? ", attributes: [
            .font: NSFont.systemFont(ofSize: 12, weight: .bold), .foregroundColor: rgb(0xfbbf24)])
        text.append(NSAttributedString(string: summary, attributes: [
            .font: NSFont.systemFont(ofSize: 12.5, weight: .medium), .foregroundColor: NSColor(white: 1, alpha: 0.92)]))
        label.attributedStringValue = text
        let labelWidth = min(300, ceil(text.size().width) + 4)
        let total = 14 + labelWidth + 10 + buttonWidth(allowButton) + 5 + buttonWidth(denyButton) + 4
        return min(480, max(260, total))
    }

    override func layout() {
        super.layout()
        let h = bounds.height, size: CGFloat = 26, y = (h - size) / 2
        let deny = buttonWidth(denyButton), allow = buttonWidth(allowButton)
        denyButton.frame = NSRect(x: bounds.width - 4 - deny, y: y, width: deny, height: size)
        allowButton.frame = NSRect(x: denyButton.frame.minX - 5 - allow, y: y, width: allow, height: size)
        let labelHeight = ceil(label.intrinsicContentSize.height)
        label.frame = NSRect(x: 14, y: (h - labelHeight) / 2, width: max(20, allowButton.frame.minX - 10 - 14),
                             height: labelHeight)
    }
}

struct Ripple {
    var center: CGPoint
    var start: TimeInterval
    var color: UInt32
}

final class AnnotationCanvasView: NSView {
    var items: [Annotation] = []

    // AI ghost cursor, in view coordinates (flipped, origin top left of the shared target).
    var onCursorGone: (() -> Void)?
    private var cursorPoint: CGPoint?
    private var glideFrom = CGPoint.zero
    private var glideTo = CGPoint.zero
    private var glideStart: TimeInterval = 0
    private var glideDuration: TimeInterval = 0
    private var cursorLabel = ""
    private var cursorActive: TimeInterval = 0
    private var cursorAlpha: CGFloat = 0
    private var ripples: [Ripple] = []
    private var animTimer: Timer?
    private var lastCursorDirty = CGRect.null
    private var forceRedraw = false

    var cursorShown: Bool { cursorPoint != nil }

    override var isFlipped: Bool { true }
    override var isOpaque: Bool { false }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
    }

    required init?(coder: NSCoder) { nil }

    func setItems(_ next: [Annotation], animated: Bool) {
        items = next
        if animated {
            let fade = CATransition()
            fade.type = .fade
            fade.duration = 0.18
            layer?.add(fade, forKey: "fade")
        }
        needsDisplay = true
    }

    private func px(_ x: Double) -> CGFloat { CGFloat(x / 1000) * bounds.width }
    private func py(_ y: Double) -> CGFloat { CGFloat(y / 1000) * bounds.height }
    private func point(_ p: [Double]) -> CGPoint { CGPoint(x: px(p[1]), y: py(p[0])) }
    private func rect(_ b: [Double]) -> CGRect {
        CGRect(x: px(b[1]), y: py(b[0]), width: max(8, px(b[3] - b[1])), height: max(8, py(b[2] - b[0])))
    }

    private func glow(_ color: NSColor, blur: CGFloat = 10) {
        let shadow = NSShadow()
        shadow.shadowColor = color.withAlphaComponent(0.85)
        shadow.shadowBlurRadius = blur
        shadow.shadowOffset = .zero
        shadow.set()
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.set()
        bounds.fill(using: .copy)
        let spots = items.filter { $0.kind == .spotlight }
        if !spots.isEmpty { drawSpotlights(spots) }
        for item in items where item.kind == .box || item.kind == .circle { drawShape(item) }
        for item in items where item.kind == .arrow { drawArrow(item) }
        for item in items { if let text = item.label { drawLabel(text, for: item) } }
        drawRipples()
        drawCursor()
    }

    // MARK: Ghost cursor

    /// Glides the cursor to `target` over `duration` seconds, fading it in when it was hidden.
    func moveCursor(to target: CGPoint, label: String, duration: TimeInterval) {
        let now = ProcessInfo.processInfo.systemUptime
        let from = cursorPoint ?? CGPoint(x: target.x - 36, y: target.y - 24)
        if cursorPoint == nil { cursorAlpha = 0 }
        glideFrom = from
        glideTo = target
        glideStart = now
        glideDuration = max(0, duration)
        cursorLabel = truncated(label, 28)
        cursorActive = now
        cursorPoint = duration > 0 ? from : target
        forceRedraw = true
        startAnimating()
        tick()
    }

    func touchCursor() {
        guard cursorPoint != nil else { return }
        cursorActive = ProcessInfo.processInfo.systemUptime
        startAnimating()
    }

    func addRipple(at center: CGPoint, color: UInt32) {
        ripples.append(Ripple(center: center, start: ProcessInfo.processInfo.systemUptime, color: color))
        cursorActive = ProcessInfo.processInfo.systemUptime
        startAnimating()
        tick()
    }

    func hideCursor() {
        let hadCursor = cursorPoint != nil || !ripples.isEmpty
        cursorPoint = nil
        ripples.removeAll()
        cursorAlpha = 0
        animTimer?.invalidate()
        animTimer = nil
        if !lastCursorDirty.isNull { setNeedsDisplay(lastCursorDirty) }
        lastCursorDirty = .null
        if hadCursor { onCursorGone?() }
    }

    private func startAnimating() {
        guard animTimer == nil else { return }
        animTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
    }

    private func tick() {
        let now = ProcessInfo.processInfo.systemUptime
        let before = (cursorPoint, cursorAlpha, ripples.count)
        ripples.removeAll { now - $0.start >= rippleDuration }
        if cursorPoint != nil {
            if glideDuration > 0 {
                let t = min(1, (now - glideStart) / glideDuration)
                let e = CGFloat(1 - pow(1 - t, 3))  // ease out cubic
                cursorPoint = CGPoint(x: glideFrom.x + (glideTo.x - glideFrom.x) * e,
                                      y: glideFrom.y + (glideTo.y - glideFrom.y) * e)
                if t >= 1 { glideDuration = 0 }
            } else {
                cursorPoint = glideTo
            }
            let idle = now - cursorActive
            if idle > cursorIdleFade {
                cursorAlpha = CGFloat(max(0, 1 - (idle - cursorIdleFade) / cursorFadeDuration))
            } else {
                cursorAlpha = min(1, cursorAlpha + 0.2)
            }
        }
        let changed = before.0 != cursorPoint || before.1 != cursorAlpha || before.2 != ripples.count
            || !ripples.isEmpty || lastCursorDirty.isNull || forceRedraw
        forceRedraw = false
        if changed {
            let dirty = cursorDirtyRect(now: now)
            let region = lastCursorDirty.isNull ? dirty : (dirty.isNull ? lastCursorDirty : lastCursorDirty.union(dirty))
            if !region.isNull { setNeedsDisplay(region) }
            lastCursorDirty = dirty
        }
        if cursorPoint != nil && cursorAlpha <= 0 && now - cursorActive > cursorIdleFade {
            hideCursor()
            return
        }
        if cursorPoint == nil && ripples.isEmpty {
            animTimer?.invalidate()
            animTimer = nil
        }
    }

    private func cursorPath(_ tip: CGPoint) -> NSBezierPath {
        let s: CGFloat = 1.2
        let shape: [(CGFloat, CGFloat)] = [(0, 0), (0, 17), (4.2, 13.1), (7.1, 19.6), (9.7, 18.4), (6.9, 12.1), (12.3, 12.1)]
        let path = NSBezierPath()
        for (i, p) in shape.enumerated() {
            let q = CGPoint(x: tip.x + p.0 * s, y: tip.y + p.1 * s)
            if i == 0 { path.move(to: q) } else { path.line(to: q) }
        }
        path.close()
        path.lineJoinStyle = .round
        return path
    }

    private func cursorPill(_ tip: CGPoint) -> (CGRect, NSAttributedString)? {
        guard !cursorLabel.isEmpty else { return nil }
        let text = NSAttributedString(string: cursorLabel, attributes: [
            .font: NSFont.systemFont(ofSize: 11, weight: .semibold), .foregroundColor: rgb(0x0b1220)])
        let size = text.size()
        let w = ceil(size.width) + 16, h = ceil(size.height) + 6
        var x = tip.x + 15, y = tip.y + 20
        if x + w > bounds.maxX - 4 { x = tip.x - 6 - w }
        if y + h > bounds.maxY - 4 { y = tip.y - 6 - h }
        let area = bounds.insetBy(dx: 2, dy: 2)
        return (clampRect(CGRect(x: x, y: y, width: w, height: h), area.width > w && area.height > h ? area : bounds), text)
    }

    private func cursorDirtyRect(now: TimeInterval) -> CGRect {
        var rect = CGRect.null
        if let tip = cursorPoint {
            rect = CGRect(x: tip.x - 14, y: tip.y - 14, width: 46, height: 52)
            if let (pill, _) = cursorPill(tip) { rect = rect.union(pill.insetBy(dx: -10, dy: -10)) }
        }
        for r in ripples {
            rect = rect.union(CGRect(x: r.center.x - 46, y: r.center.y - 46, width: 92, height: 92))
        }
        return rect
    }

    private func drawRipples() {
        let now = ProcessInfo.processInfo.systemUptime
        for r in ripples {
            let t = CGFloat(min(1, max(0, (now - r.start) / rippleDuration)))
            let radius = 8 + 26 * (1 - (1 - t) * (1 - t))
            let alpha = 1 - t
            let ring = NSBezierPath(ovalIn: CGRect(x: r.center.x - radius, y: r.center.y - radius,
                                                   width: radius * 2, height: radius * 2))
            let color = rgb(r.color)
            color.withAlphaComponent(0.16 * alpha).setFill()
            ring.fill()
            NSGraphicsContext.saveGraphicsState()
            glow(color.withAlphaComponent(alpha), blur: 8)
            color.withAlphaComponent(alpha).setStroke()
            ring.lineWidth = 2.5
            ring.stroke()
            NSGraphicsContext.restoreGraphicsState()
        }
    }

    private func drawCursor() {
        guard let tip = cursorPoint, cursorAlpha > 0.01, let ctx = NSGraphicsContext.current?.cgContext else { return }
        let cyan = rgb(0x38bdf8)
        ctx.saveGState()
        ctx.setAlpha(cursorAlpha)
        ctx.beginTransparencyLayer(auxiliaryInfo: nil)
        let arrow = cursorPath(tip)
        NSGraphicsContext.saveGraphicsState()
        glow(cyan, blur: 10)
        cyan.setFill()
        arrow.fill()
        NSGraphicsContext.restoreGraphicsState()
        cyan.setFill()
        arrow.fill()
        rgb(0x06080d, 0.9).setStroke()
        arrow.lineWidth = 1.6
        arrow.stroke()
        if let (pill, text) = cursorPill(tip) {
            let shape = NSBezierPath(roundedRect: pill, xRadius: pill.height / 2, yRadius: pill.height / 2)
            NSGraphicsContext.saveGraphicsState()
            let shadow = NSShadow()
            shadow.shadowColor = NSColor(white: 0, alpha: 0.4)
            shadow.shadowBlurRadius = 6
            shadow.shadowOffset = NSSize(width: 0, height: -1)
            shadow.set()
            cyan.setFill()
            shape.fill()
            NSGraphicsContext.restoreGraphicsState()
            rgb(0x06080d, 0.45).setStroke()
            shape.lineWidth = 1
            shape.stroke()
            let size = text.size()
            text.draw(at: CGPoint(x: pill.midX - size.width / 2, y: pill.midY - size.height / 2))
        }
        ctx.endTransparencyLayer()
        ctx.restoreGState()
    }

    private func drawSpotlights(_ spots: [Annotation]) {
        let cutouts = spots.compactMap { $0.box.map { rect($0).insetBy(dx: -6, dy: -6) } }
        let dim = NSBezierPath(rect: bounds)
        for r in cutouts { dim.append(NSBezierPath(roundedRect: r, xRadius: 12, yRadius: 12)) }
        dim.windingRule = .evenOdd
        rgb(0x080a10, 0.48).setFill()
        dim.fill()
        for (spot, r) in zip(spots, cutouts) {
            let color = rgb(spot.color)
            NSGraphicsContext.saveGraphicsState()
            glow(color, blur: 12)
            color.setStroke()
            let rim = NSBezierPath(roundedRect: r, xRadius: 12, yRadius: 12)
            rim.lineWidth = 3
            rim.stroke()
            NSGraphicsContext.restoreGraphicsState()
        }
    }

    private func shapeRect(_ item: Annotation) -> CGRect? {
        guard let b = item.box else { return nil }
        let r = rect(b)
        switch item.kind {
        case .circle: return r.insetBy(dx: -4, dy: -4)
        case .spotlight: return r.insetBy(dx: -6, dy: -6)
        default: return r
        }
    }

    private func drawShape(_ item: Annotation) {
        guard let r = shapeRect(item) else { return }
        let color = rgb(item.color)
        let path: NSBezierPath
        if item.kind == .circle {
            path = NSBezierPath(ovalIn: r)
            path.lineWidth = 3.5
        } else {
            let radius = min(10, r.width / 2, r.height / 2)
            path = NSBezierPath(roundedRect: r, xRadius: radius, yRadius: radius)
            path.lineWidth = 3
        }
        color.withAlphaComponent(item.kind == .circle ? 0.10 : 0.12).setFill()
        path.fill()
        NSGraphicsContext.saveGraphicsState()
        glow(color)
        color.setStroke()
        path.stroke()
        NSGraphicsContext.restoreGraphicsState()
    }

    private func arrowPoints(_ item: Annotation) -> (CGPoint, CGPoint)? {
        let area = bounds.insetBy(dx: 16, dy: 16)
        guard area.width > 0, area.height > 0 else { return nil }
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        var tip = item.to.map(point)
        var tail = item.from.map(point)
        let diag = 1 / CGFloat(2).squareRoot()
        if tip == nil, let b = item.box {
            let r = rect(b)
            if let f = tail, !r.contains(f) {
                let edge = clampPoint(f, r)
                let len = max(1, distance(f, edge))
                tip = CGPoint(x: edge.x + (f.x - edge.x) / len * 6, y: edge.y + (f.y - edge.y) / len * 6)
            } else {
                // Come in diagonally from the side of the box with more room.
                let u = CGPoint(x: (r.midX < center.x ? 1 : -1) * diag, y: (r.midY < center.y ? 1 : -1) * diag)
                let t = min((r.width / 2) / abs(u.x), (r.height / 2) / abs(u.y)) + 6
                tip = CGPoint(x: r.midX + u.x * t, y: r.midY + u.y * t)
            }
        }
        guard var end = tip else { return nil }
        end = clampPoint(end, bounds.insetBy(dx: 4, dy: 4))
        if let f = tail {
            tail = clampPoint(f, area)
        } else {
            let primary = CGPoint(x: (center.x >= end.x ? 1 : -1) * diag, y: (center.y >= end.y ? 1 : -1) * diag)
            let options = [primary, CGPoint(x: -primary.x, y: primary.y),
                           CGPoint(x: primary.x, y: -primary.y), CGPoint(x: -primary.x, y: -primary.y)]
            var best = clampPoint(CGPoint(x: end.x + primary.x * 90, y: end.y + primary.y * 90), area)
            for u in options where distance(best, end) < 60 {
                let candidate = clampPoint(CGPoint(x: end.x + u.x * 90, y: end.y + u.y * 90), area)
                if distance(candidate, end) > distance(best, end) { best = candidate }
            }
            tail = best
        }
        guard let start = tail, distance(start, end) >= 6 else { return nil }
        return (start, end)
    }

    private func drawArrow(_ item: Annotation) {
        guard let (start, end) = arrowPoints(item) else { return }
        let color = rgb(item.color)
        let len = distance(start, end)
        let u = CGPoint(x: (end.x - start.x) / len, y: (end.y - start.y) / len)
        let perp = CGPoint(x: -u.y, y: u.x)
        let bend = min(len * 0.12, 28)
        let control = CGPoint(x: (start.x + end.x) / 2 + perp.x * bend, y: (start.y + end.y) / 2 + perp.y * bend)
        let tangentLen = max(1, distance(end, control))
        let t = CGPoint(x: (end.x - control.x) / tangentLen, y: (end.y - control.y) / tangentLen)
        let tn = CGPoint(x: -t.y, y: t.x)
        let headLen = min(18, len * 0.45), headWidth = headLen * 0.9
        let back = CGPoint(x: end.x - t.x * headLen, y: end.y - t.y * headLen)
        let shaftEnd = CGPoint(x: end.x - t.x * headLen * 0.6, y: end.y - t.y * headLen * 0.6)

        let shaft = NSBezierPath()
        shaft.move(to: start)
        shaft.curve(to: shaftEnd,
                    controlPoint1: CGPoint(x: start.x + (control.x - start.x) * 2 / 3, y: start.y + (control.y - start.y) * 2 / 3),
                    controlPoint2: CGPoint(x: shaftEnd.x + (control.x - shaftEnd.x) * 2 / 3, y: shaftEnd.y + (control.y - shaftEnd.y) * 2 / 3))
        shaft.lineCapStyle = .round
        shaft.lineJoinStyle = .round

        let head = NSBezierPath()
        head.move(to: end)
        head.line(to: CGPoint(x: back.x + tn.x * headWidth / 2, y: back.y + tn.y * headWidth / 2))
        head.line(to: CGPoint(x: back.x - tn.x * headWidth / 2, y: back.y - tn.y * headWidth / 2))
        head.close()
        head.lineJoinStyle = .round

        // Dark outline first so the arrow reads on white pages too.
        let outline = NSColor(srgbRed: 0.03, green: 0.04, blue: 0.06, alpha: 0.55)
        outline.setStroke()
        shaft.lineWidth = 7.5
        shaft.stroke()
        head.lineWidth = 3.5
        head.stroke()

        NSGraphicsContext.saveGraphicsState()
        glow(color, blur: 8)
        color.setStroke()
        shaft.lineWidth = 4
        shaft.stroke()
        color.setFill()
        head.fill()
        NSGraphicsContext.restoreGraphicsState()
    }

    private func drawLabel(_ text: String, for item: Annotation) {
        let area = bounds.width > 40 && bounds.height > 40 ? bounds.insetBy(dx: 12, dy: 12) : bounds
        let para = NSMutableParagraphStyle()
        para.lineBreakMode = .byWordWrapping
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 13, weight: .semibold),
            .foregroundColor: NSColor.white, .paragraphStyle: para]
        let padX: CGFloat = 11, padY: CGFloat = 6
        let maxPill = min(280, area.width)
        let maxText = max(20, maxPill - padX * 2)
        let lineHeight = ceil(NSFont.systemFont(ofSize: 13, weight: .semibold).boundingRectForFont.height)
        let measured = (text as NSString).boundingRect(with: NSSize(width: maxText, height: 400),
                                                       options: [.usesLineFragmentOrigin, .usesFontLeading],
                                                       attributes: attrs)
        let textSize = NSSize(width: min(maxText, ceil(measured.width)), height: min(lineHeight * 3, ceil(measured.height)))
        let size = NSSize(width: textSize.width + padX * 2, height: textSize.height + padY * 2)
        let gap: CGFloat = 10

        var pill: CGRect
        if item.kind == .arrow, let (start, end) = arrowPoints(item) {
            let y = start.y <= end.y ? start.y - gap - size.height : start.y + gap
            pill = CGRect(x: start.x - size.width / 2, y: y, width: size.width, height: size.height)
        } else if let r = shapeRect(item) {
            if item.kind == .label {
                pill = CGRect(x: r.midX - size.width / 2, y: r.midY - size.height / 2, width: size.width, height: size.height)
            } else {
                var y = r.minY - gap - size.height
                if y < area.minY { y = r.maxY + gap }
                if y + size.height > area.maxY { y = r.minY + 8 }
                pill = CGRect(x: r.midX - size.width / 2, y: y, width: size.width, height: size.height)
            }
        } else if let p = item.to.map(point) ?? item.from.map(point) {
            pill = CGRect(x: p.x - size.width / 2, y: p.y + gap, width: size.width, height: size.height)
        } else {
            pill = CGRect(x: bounds.midX - size.width / 2, y: area.minY + 12, width: size.width, height: size.height)
        }
        pill = clampRect(pill, area)

        let color = rgb(item.color)
        let shape = NSBezierPath(roundedRect: pill, xRadius: min(12, pill.height / 2), yRadius: min(12, pill.height / 2))
        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = NSColor(white: 0, alpha: 0.45)
        shadow.shadowBlurRadius = 8
        shadow.shadowOffset = NSSize(width: 0, height: -2)
        shadow.set()
        rgb(0x0f1117, 0.92).setFill()
        shape.fill()
        NSGraphicsContext.restoreGraphicsState()
        color.setStroke()
        shape.lineWidth = 1.5
        shape.stroke()
        (text as NSString).draw(with: CGRect(x: pill.minX + padX, y: pill.minY + padY, width: textSize.width, height: textSize.height),
                                options: [.usesLineFragmentOrigin, .usesFontLeading, .truncatesLastVisibleLine],
                                attributes: attrs)
    }
}

// MARK: Controller

struct ActionError: Error {
    let code: String
    let message: String

    static let disabled = ActionError(code: "disabled", message: "Desktop control is disabled.")
    static let paused = ActionError(code: "paused", message: "User took control; paused.")
    static func bad(_ message: String) -> ActionError { ActionError(code: "bad_request", message: message) }
}

struct PendingApproval: Equatable {
    var id: String
    var summary: String
}

enum PauseReason {
    case user, emergency, button, remote

    var note: String {
        switch self {
        case .user: return "You have control"
        case .emergency: return "Emergency stop"
        case .button, .remote: return ""
        }
    }
}

@MainActor
final class Overlay {
    let notch: OverlayPanel
    let notchView: NotchView
    let canvas: OverlayPanel
    let canvasView: AnnotationCanvasView
    let approval: OverlayPanel
    let approvalView: ApprovalView

    // Skydive desktop control
    var controlEnabled = false
    var controlPaused = false
    var pauseLatched = false  // a pause raised here, held until the parent confirms it or the user resumes
    var pauseReason: PauseReason?
    var pauseOnMouseMove = false  // false is tandem mode: the human pointer never pauses control
    var pendingApproval: PendingApproval? {
        didSet {
            // Both an inline decision (state update) and a pill decision end the old pointer gesture.
            if oldValue != nil && pendingApproval == nil { lastSyntheticPoint = nil }
        }
    }
    var dismissedApprovals: [String] = []
    var ignoreHumanMouseUntil = Date.distantPast
    var lastSyntheticPoint: CGPoint?
    var lastEscape: TimeInterval = 0
    var keyMonitors: [Any] = []
    var mouseMonitors: [Any] = []
    var actionQueue: [[String: Any]] = []
    var actionRunning = false
    var targetCGRect: CGRect?
    lazy var eventSource: CGEventSource? = {
        let src = CGEventSource(stateID: .hidSystemState)
        src?.userData = SYNTHETIC_TAG
        src?.localEventsSuppressionInterval = 0.0
        return src
    }()

    var items: [Annotation] = []
    var botName = "Agent"
    var phase = "connecting"
    var muted = false
    var sharing = false
    var showNotch = true
    var hasState = false
    var source = ""
    var trackedWindow: CGWindowID?
    var trackTimer: Timer?
    var ttlTimer: Timer?
    var targetRect: NSRect?
    var lastWindowRect: CGRect?
    var notchScreenID: CGDirectDisplayID?
    var notchUserPlaced = false
    var placingNotch = false
    var lastCommand = ProcessInfo.processInfo.systemUptime

    init() {
        let notchFrame = NSRect(x: 0, y: 0, width: notchMinWidth, height: notchHeight)
        notch = OverlayPanel(contentRect: notchFrame, styleMask: [.borderless, .nonactivatingPanel],
                             backing: .buffered, defer: false)
        notch.isFloatingPanel = true  // resets level to .floating, so it must come before level
        notch.level = .statusBar
        notch.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        notch.hidesOnDeactivate = false
        notch.hasShadow = true
        notch.isOpaque = false
        notch.backgroundColor = .clear
        notch.isMovableByWindowBackground = true
        notch.becomesKeyOnlyIfNeeded = true
        notch.worksWhenModal = true
        notch.sharingType = .none
        notchView = NotchView(frame: notchFrame)
        notch.contentView = notchView

        canvas = OverlayPanel(contentRect: NSRect(x: 0, y: 0, width: 100, height: 100),
                              styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        canvas.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.floatingWindow)) + 2)
        canvas.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        canvas.ignoresMouseEvents = true
        canvas.hidesOnDeactivate = false
        canvas.isOpaque = false
        canvas.backgroundColor = .clear
        canvas.hasShadow = false
        canvas.sharingType = .readOnly
        canvasView = AnnotationCanvasView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        canvasView.autoresizingMask = [.width, .height]
        canvas.contentView = canvasView

        let approvalFrame = NSRect(x: 0, y: 0, width: 300, height: approvalHeight)
        approval = OverlayPanel(contentRect: approvalFrame, styleMask: [.borderless, .nonactivatingPanel],
                                backing: .buffered, defer: false)
        approval.isFloatingPanel = true
        approval.level = .statusBar
        approval.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        approval.hidesOnDeactivate = false
        approval.hasShadow = true
        approval.isOpaque = false
        approval.backgroundColor = .clear
        approval.isMovableByWindowBackground = false
        approval.becomesKeyOnlyIfNeeded = true
        approval.worksWhenModal = true
        approval.sharingType = .none
        approvalView = ApprovalView(frame: approvalFrame)
        approval.contentView = approvalView
    }

    func start() {
        notchView.muteButton.onClick = { emit(#"{"event":"action","action":"toggle_mute"}"#) }
        notchView.clearButton.onClick = { [unowned self] in
            self.setItems([])
            emit(#"{"event":"action","action":"clear_annotations"}"#)
        }
        notchView.endButton.onClick = { emit(#"{"event":"action","action":"stop_call"}"#) }
        notchView.controlButton.onClick = { [unowned self] in
            if self.controlPaused { self.resumeFromPill() } else { self.pauseFromPill() }
        }
        approvalView.allowButton.onClick = { [unowned self] in self.answerApproval("approve_action") }
        approvalView.denyButton.onClick = { [unowned self] in self.answerApproval("deny_action") }
        canvasView.onCursorGone = { [unowned self] in self.updateCanvasVisibility(fade: false) }

        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification,
                                               object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { self.lastWindowRect = nil; self.refreshTarget() }
        }
        NotificationCenter.default.addObserver(forName: NSWindow.didMoveNotification, object: notch, queue: .main) { _ in
            MainActor.assumeIsolated {
                if !self.placingNotch { self.notchUserPlaced = true }
                self.positionApproval()
            }
        }
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
            MainActor.assumeIsolated {
                if ProcessInfo.processInfo.systemUptime - self.lastCommand > idleLimit { exit(0) }
            }
        }
        setSource("display:1")
        emit(#"{"event":"ready"}"#)
    }

    func handle(_ line: String) {
        lastCommand = ProcessInfo.processInfo.systemUptime
        guard let data = line.data(using: .utf8),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let cmd = obj["cmd"] as? String
        else { return }
        switch cmd {
        case "state": applyState(obj)
        case "annotate": annotate(obj)
        case "action": enqueueAction(obj)
        case "clear":
            setItems([])
            emit(#"{"event":"cleared","count":0}"#)
        case "quit":
            removeMonitors()
            exit(0)
        default: break  // ping and unknown commands only reset the watchdog
        }
    }

    private func applyState(_ obj: [String: Any]) {
        if let name = (obj["bot_name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            botName = name
        }
        if let p = obj["phase"] as? String, !p.isEmpty { phase = p.lowercased() }
        if let m = obj["muted"] as? Bool { muted = m }
        if let s = obj["sharing"] as? Bool { sharing = s }
        showNotch = (obj["show_notch"] as? Bool) ?? true
        hasState = true
        if let src = obj["source"] as? String { setSource(src) }
        applyControlState(obj)
        updateNotch()
        updateApproval()
        updateCanvasVisibility(fade: true)
    }

    // MARK: Skydive control state

    /// control_enabled is fail closed (absent means false). control_paused is sticky (absent keeps the
    /// current value), and a pause raised here ignores control_paused false until the parent has echoed
    /// control_paused true or the user pressed Resume.
    private func applyControlState(_ obj: [String: Any]) {
        let enabled = (obj["control_enabled"] as? Bool) ?? false
        let pauseOnMove = (obj["pause_on_mouse_move"] as? Bool) ?? false
        if pauseOnMove != pauseOnMouseMove {
            pauseOnMouseMove = pauseOnMove
            // Moves count again only after the agent next places the pointer.
            lastSyntheticPoint = nil
        }
        if let paused = obj["control_paused"] as? Bool {
            if paused {
                controlPaused = true
                pauseLatched = false
                if pauseReason == nil { pauseReason = .remote }
            } else if !pauseLatched {
                if controlPaused { lastSyntheticPoint = nil }
                controlPaused = false
                pauseReason = nil
            }
        }
        if enabled != controlEnabled {
            controlEnabled = enabled
            lastSyntheticPoint = nil
            if !enabled {
                pauseLatched = false
                failQueuedActions(.disabled)
            }
        }
        if controlPaused { failQueuedActions(.paused) }
        updateMonitors()

        switch obj["pending_approval"] {
        case let raw as [String: Any]:
            let rawID = raw["id"] ?? raw["approval_id"]
            let id = (rawID as? String) ?? (rawID as? NSNumber)?.stringValue ?? ""
            let summary = ((raw["summary"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if id.isEmpty || dismissedApprovals.contains(id) {
                pendingApproval = nil
            } else {
                pendingApproval = PendingApproval(id: id, summary: truncated(summary.isEmpty ? "Run the next action" : summary, 140))
            }
        default:
            pendingApproval = nil
        }
    }

    private func controlMode() -> ControlMode {
        guard controlEnabled else { return .off }
        return controlPaused ? .paused(pauseReason?.note ?? "") : .active
    }

    private func pauseLocally(_ reason: PauseReason) {
        controlPaused = true
        pauseLatched = true
        pauseReason = reason
        failQueuedActions(.paused)
        updateNotch()
    }

    private func pauseFromPill() {
        guard controlEnabled, !controlPaused else { return }
        pauseLocally(.button)
        emit(#"{"event":"action","action":"pause_control"}"#)
    }

    private func resumeFromPill() {
        guard controlEnabled, controlPaused else { return }
        controlPaused = false
        pauseLatched = false
        pauseReason = nil
        lastSyntheticPoint = nil
        updateNotch()
        emit(#"{"event":"action","action":"resume_control"}"#)
    }

    private func emergencyStop() {
        controlPaused = true
        pauseLatched = true
        pauseReason = .emergency
        failQueuedActions(.paused)
        dismissPendingApproval()
        setItems([])
        canvasView.hideCursor()
        updateApproval()
        updateCanvasVisibility(fade: false)
        emit(#"{"event":"action","action":"emergency_stop"}"#)
    }

    private func dismissPendingApproval() {
        guard let pending = pendingApproval else { return }
        dismissedApprovals.append(pending.id)
        if dismissedApprovals.count > 64 { dismissedApprovals.removeFirst(dismissedApprovals.count - 64) }
        pendingApproval = nil
    }

    private func answerApproval(_ action: String) {
        guard let pending = pendingApproval else { return }
        dismissPendingApproval()
        updateApproval()
        emitJSON(["event": "action", "action": action, "approval_id": pending.id])
    }

    // MARK: Override monitors (installed only while control is enabled)

    /// The double Escape monitors stay installed for as long as control is enabled. The human pointer
    /// monitor exists only when pause_on_mouse_move is on, so tandem mode never sees the user's mouse.
    private func updateMonitors() {
        if controlEnabled && keyMonitors.isEmpty {
            installKeyMonitors()
        } else if !controlEnabled && !keyMonitors.isEmpty {
            keyMonitors.forEach(NSEvent.removeMonitor)
            keyMonitors.removeAll()
        }
        let wantMouse = controlEnabled && pauseOnMouseMove
        if wantMouse && mouseMonitors.isEmpty {
            if let m = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved, .leftMouseDown, .rightMouseDown], handler: { [weak self] event in
                MainActor.assumeIsolated { self?.humanMouse(event) }
            }) { mouseMonitors.append(m) }
        } else if !wantMouse && !mouseMonitors.isEmpty {
            mouseMonitors.forEach(NSEvent.removeMonitor)
            mouseMonitors.removeAll()
        }
    }

    private func installKeyMonitors() {
        if let m = NSEvent.addGlobalMonitorForEvents(matching: .keyDown, handler: { [weak self] event in
            MainActor.assumeIsolated { self?.keyDown(event) }
        }) { keyMonitors.append(m) }
        if let m = NSEvent.addLocalMonitorForEvents(matching: .keyDown, handler: { [weak self] event in
            MainActor.assumeIsolated { self?.keyDown(event) }
            return event
        }) { keyMonitors.append(m) }
    }

    func removeMonitors() {
        (keyMonitors + mouseMonitors).forEach(NSEvent.removeMonitor)
        keyMonitors.removeAll()
        mouseMonitors.removeAll()
    }

    private func isSynthetic(_ event: NSEvent) -> Bool {
        event.cgEvent?.getIntegerValueField(.eventSourceUserData) == SYNTHETIC_TAG
    }

    private func humanMouse(_ event: NSEvent) {
        guard controlEnabled, pauseOnMouseMove, !controlPaused, pendingApproval == nil,
              !isSynthetic(event), Date() > ignoreHumanMouseUntil else { return }
        if event.type == .mouseMoved {
            // Moves count only after the agent has placed the pointer somewhere it can be taken from.
            guard let last = lastSyntheticPoint, let location = event.cgEvent?.location,
                  distance(location, last) > humanMoveThreshold
            else { return }
        }
        pauseLocally(.user)
        emit(#"{"event":"action","action":"user_took_control"}"#)
    }

    private func keyDown(_ event: NSEvent) {
        guard event.keyCode == 53, controlEnabled, !isSynthetic(event) else { return }
        let now = ProcessInfo.processInfo.systemUptime
        if now - lastEscape <= escapeDoubleTap {
            lastEscape = 0
            emergencyStop()
        } else {
            lastEscape = now
        }
    }

    // MARK: Desktop actions

    private func enqueueAction(_ obj: [String: Any]) {
        actionQueue.append(obj)
        guard !actionRunning else { return }
        actionRunning = true
        Task { @MainActor in
            while !self.actionQueue.isEmpty {
                let next = self.actionQueue.removeFirst()
                await self.runAction(next)
            }
            self.actionRunning = false
        }
    }

    private func failQueuedActions(_ error: ActionError) {
        let queued = actionQueue
        actionQueue.removeAll()
        for obj in queued { report(actionID(obj), error) }
    }

    private func actionID(_ obj: [String: Any]) -> String {
        (obj["action_id"] as? String) ?? (obj["action_id"] as? NSNumber)?.stringValue ?? ""
    }

    private func report(_ id: String, _ error: ActionError) {
        emitJSON(["event": "action_result", "action_id": id, "ok": false, "code": error.code, "error": error.message])
    }

    private func checkpoint() throws {
        if !controlEnabled { throw ActionError.disabled }
        if controlPaused { throw ActionError.paused }
    }

    /// Sleeps without giving up; used between paired events (down then up) that must always complete.
    private func sleepRaw(_ seconds: Double) async {
        try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
        lastCommand = ProcessInfo.processInfo.systemUptime
    }

    private func runAction(_ obj: [String: Any]) async {
        let id = actionID(obj)
        let kind = ((obj["kind"] as? String) ?? "").lowercased()
        do {
            try checkpoint()
            let cgKinds: Set<String> = ["click", "double_click", "right_click", "move", "drag", "scroll", "type_text", "hotkey"]
            guard cgKinds.contains(kind) || kind == "open_app" else { throw ActionError.bad("Unknown action kind.") }
            if cgKinds.contains(kind) && !AXIsProcessTrusted() {
                throw ActionError(code: "no_accessibility", message: "macOS Accessibility permission is required for osascript and Hermes.")
            }
            if let src = obj["source"] as? String, src != source { setSource(src) } else { refreshTarget() }
            try await perform(kind, obj)
            emitJSON(["event": "action_result", "action_id": id, "ok": true, "kind": kind])
        } catch let error as ActionError {
            report(id, error)
        } catch {
            report(id, ActionError(code: "failed", message: "\(error)"))
        }
    }

    private func number(_ obj: [String: Any], _ key: String) -> Double? {
        guard let n = obj[key] as? NSNumber, !(obj[key] is Bool) else { return nil }
        let v = n.doubleValue
        return v.isFinite ? v : nil
    }

    /// Normalized 0 to 1000 (y, x) over the shared target to a CoreGraphics global point.
    private func targetPoint(_ obj: [String: Any], y yKey: String, x xKey: String) throws -> CGPoint? {
        guard let y = number(obj, yKey), let x = number(obj, xKey) else { return nil }
        guard let rect = targetCGRect else {
            throw ActionError(code: "no_target", message: "The shared screen or window is not visible.")
        }
        return CGPoint(x: rect.minX + CGFloat(clamp1000(x) / 1000) * max(0, rect.width - 1),
                       y: rect.minY + CGFloat(clamp1000(y) / 1000) * max(0, rect.height - 1))
    }

    private func requiredPoint(_ obj: [String: Any], y: String = "y", x: String = "x") throws -> CGPoint {
        guard let p = try targetPoint(obj, y: y, x: x) else { throw ActionError.bad("Missing \(y) and \(x).") }
        return p
    }

    private func local(_ p: CGPoint) -> CGPoint? {
        guard let rect = targetCGRect else { return nil }
        return CGPoint(x: p.x - rect.minX, y: p.y - rect.minY)
    }

    private func cursorLabel(_ obj: [String: Any]) -> String {
        let label = ((obj["label"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return label.isEmpty ? botName : label
    }

    private func showCursor(at p: CGPoint, label: String, duration: TimeInterval) {
        guard let point = local(p) else { return }
        canvasView.moveCursor(to: point, label: label, duration: duration)
        updateCanvasVisibility(fade: false)
    }

    private func ripple(at p: CGPoint, color: UInt32) {
        guard let point = local(p) else { return }
        canvasView.addRipple(at: point, color: color)
    }

    /// Animates the ghost cursor to the target, then rechecks that control is still allowed.
    private func glide(to p: CGPoint, label: String) async throws {
        showCursor(at: p, label: label, duration: 0.09)
        await sleepRaw(0.09)
        try checkpoint()
    }

    private func post(_ event: CGEvent?, at point: CGPoint? = nil) throws {
        guard let event else { throw ActionError(code: "failed", message: "Could not create the input event.") }
        event.setIntegerValueField(.eventSourceUserData, value: SYNTHETIC_TAG)
        ignoreHumanMouseUntil = Date().addingTimeInterval(syntheticGrace)
        if let point { lastSyntheticPoint = point }
        event.post(tap: .cghidEventTap)
    }

    private func mouse(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton, clicks: Int64 = 1) -> CGEvent? {
        let event = CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: p, mouseButton: button)
        if type != .mouseMoved { event?.setIntegerValueField(.mouseEventClickState, value: clicks) }
        return event
    }

    private func key(_ code: CGKeyCode, down: Bool, flags: CGEventFlags) -> CGEvent? {
        let event = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: down)
        event?.flags = flags
        return event
    }

    /// Tandem mode: the user's pointer position when it sits outside the target, so a click or scroll
    /// there can hand it back. Nil when pausing on mouse move, or when the pointer is already inside.
    private func tandemHome() -> CGPoint? {
        guard !pauseOnMouseMove, let rect = targetCGRect,
              let user = CGEvent(source: nil)?.location, !rect.contains(user) else { return nil }
        return user
    }

    /// Runs a pointer action, then warps the pointer back to the user's saved position, even on failure.
    private func returningPointer(to home: CGPoint?, _ body: () async throws -> Void) async throws {
        do {
            try await body()
        } catch {
            await restorePointer(home)
            throw error
        }
        await restorePointer(home)
    }

    private func restorePointer(_ home: CGPoint?) async {
        guard let home else { return }
        await sleepRaw(tandemRestoreDelay)
        try? post(mouse(.mouseMoved, home, .left))  // tagged, and no lastSyntheticPoint update
    }

    private func perform(_ kind: String, _ obj: [String: Any]) async throws {
        let label = cursorLabel(obj)
        switch kind {
        case "move":
            let p = try requiredPoint(obj)
            try await glide(to: p, label: label)
            try post(mouse(.mouseMoved, p, .left), at: p)

        case "click", "double_click":
            let p = try requiredPoint(obj)
            try await glide(to: p, label: label)
            try await returningPointer(to: tandemHome()) {
                try post(mouse(.mouseMoved, p, .left), at: p)
                ripple(at: p, color: 0x38bdf8)
                try post(mouse(.leftMouseDown, p, .left, clicks: 1), at: p)
                await sleepRaw(0.025)
                try post(mouse(.leftMouseUp, p, .left, clicks: 1), at: p)
                if kind == "double_click" {
                    await sleepRaw(0.045)
                    ripple(at: p, color: 0x38bdf8)
                    try post(mouse(.leftMouseDown, p, .left, clicks: 2), at: p)
                    await sleepRaw(0.025)
                    try post(mouse(.leftMouseUp, p, .left, clicks: 2), at: p)
                }
            }

        case "right_click":
            let p = try requiredPoint(obj)
            try await glide(to: p, label: label)
            try await returningPointer(to: tandemHome()) {
                try post(mouse(.mouseMoved, p, .right), at: p)
                ripple(at: p, color: 0xfb7185)
                try post(mouse(.rightMouseDown, p, .right), at: p)
                await sleepRaw(0.025)
                try post(mouse(.rightMouseUp, p, .right), at: p)
            }

        case "drag":
            let a = try requiredPoint(obj)
            let b = try requiredPoint(obj, y: "to_y", x: "to_x")
            try await glide(to: a, label: label)
            try post(mouse(.mouseMoved, a, .left), at: a)
            try post(mouse(.leftMouseDown, a, .left), at: a)
            await sleepRaw(0.04)
            var current = a
            var interrupted: ActionError?
            for step in 1...8 {
                let t = CGFloat(step) / 8
                let e = t < 0.5 ? 2 * t * t : 1 - pow(-2 * t + 2, 2) / 2  // ease in out
                current = CGPoint(x: a.x + (b.x - a.x) * e, y: a.y + (b.y - a.y) * e)
                try? post(mouse(.leftMouseDragged, current, .left), at: current)
                if let point = local(current) { canvasView.moveCursor(to: point, label: label, duration: 0) }
                await sleepRaw(0.02)
                do { try checkpoint() } catch let error as ActionError { interrupted = error; break }
            }
            // Always release the button, even when the user took over mid drag.
            try post(mouse(.leftMouseUp, current, .left), at: current)
            if let interrupted { throw interrupted }

        case "scroll":
            let dy = Int32(max(-10000, min(10000, number(obj, "dy") ?? 0)))
            let dx = Int32(max(-10000, min(10000, number(obj, "dx") ?? 0)))
            guard dx != 0 || dy != 0 else { throw ActionError.bad("Scroll needs dx or dy.") }
            if let p = try targetPoint(obj, y: "y", x: "x") {
                try await glide(to: p, label: label)
                try await returningPointer(to: tandemHome()) {
                    try post(mouse(.mouseMoved, p, .left), at: p)
                    try post(CGEvent(scrollWheelEvent2Source: eventSource, units: .pixel, wheelCount: 2,
                                     wheel1: dy, wheel2: dx, wheel3: 0))
                }
            } else {
                canvasView.touchCursor()
                try post(CGEvent(scrollWheelEvent2Source: eventSource, units: .pixel, wheelCount: 2,
                                 wheel1: dy, wheel2: dx, wheel3: 0))
            }

        case "type_text":
            guard let text = obj["text"] as? String, !text.isEmpty else { throw ActionError.bad("type_text needs text.") }
            guard text.count <= maxTypeLength else { throw ActionError.bad("Text is longer than \(maxTypeLength) characters.") }
            if let p = try targetPoint(obj, y: "y", x: "x") { showCursor(at: p, label: label, duration: 0.09) }
            // Pace by UTF-16 units, including control keys, so a 500-character action stays well
            // below the backend timeout. Keep Return and Tab as real keys and surrogate pairs intact.
            let units = Array(text.utf16)
            var i = 0
            var nextYield = 16
            while i < units.count {
                try checkpoint()
                let first = units[i]
                if first == 9 || first == 10 || first == 13 {
                    let code: CGKeyCode = first == 9 ? 48 : 36
                    try post(key(code, down: true, flags: []))
                    try post(key(code, down: false, flags: []))
                    i += 1
                    if first == 13 && i < units.count && units[i] == 10 { i += 1 }
                } else {
                    let start = i
                    while i < units.count && i - start < 16 {
                        let unit = units[i]
                        if unit == 9 || unit == 10 || unit == 13 { break }
                        if i - start == 15 && UTF16.isLeadSurrogate(unit) { break }
                        i += 1
                    }
                    var chunk = Array(units[start..<i])
                    for down in [true, false] {
                        let event = key(0, down: down, flags: [])
                        event?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
                        try post(event)
                    }
                }
                if i >= nextYield && i < units.count {
                    await sleepRaw(0.002)
                    nextYield = i + 16
                }
            }
            canvasView.touchCursor()

        case "hotkey":
            var names: [String] = []
            if let list = obj["keys"] as? [Any] {
                names = list.compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespaces).lowercased() }
            } else if let combo = obj["keys"] as? String {
                names = combo.split(separator: "+").map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
            }
            names = names.filter { !$0.isEmpty }
            var mods: [(CGEventFlags, CGKeyCode)] = []
            var main: CGKeyCode?
            for name in names {
                if let mod = modifierKey(name) {
                    if !mods.contains(where: { $0.1 == mod.1 }) { mods.append(mod) }
                } else if main == nil, let code = keyCodes[name] {
                    main = code
                } else {
                    throw ActionError.bad("Unsupported key: \(name).")
                }
            }
            guard let main else { throw ActionError.bad("Hotkey needs one non modifier key.") }
            canvasView.touchCursor()
            var flags: CGEventFlags = []
            for (flag, code) in mods {
                flags.insert(flag)
                try post(key(code, down: true, flags: flags))
                await sleepRaw(0.01)
            }
            try post(key(main, down: true, flags: flags))
            await sleepRaw(0.02)
            try post(key(main, down: false, flags: flags))
            for (flag, code) in mods.reversed() {
                await sleepRaw(0.01)
                flags.remove(flag)
                try post(key(code, down: false, flags: flags))
            }

        case "open_app":
            let app = ((obj["app"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !app.isEmpty, app.count <= 200, !app.hasPrefix("-"), !app.contains("\0") else {
                throw ActionError.bad("open_app needs an app name.")
            }
            let looksLikeBundle = app.contains(".") && !app.contains(" ") && !app.contains("/")
            let args = looksLikeBundle && NSWorkspace.shared.urlForApplication(withBundleIdentifier: app) != nil
                ? ["-b", app] : ["-a", app]
            let status = await runOpen(args)
            guard status == 0 else { throw ActionError(code: "failed", message: "Could not open \(app).") }

        default:
            throw ActionError.bad("Unknown action kind.")
        }
    }

    /// Runs /usr/bin/open with an argument array (no shell), returning its exit status.
    private func runOpen(_ args: [String]) async -> Int32 {
        await withCheckedContinuation { (continuation: CheckedContinuation<Int32, Never>) in
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            process.arguments = args
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            process.terminationHandler = { finished in continuation.resume(returning: finished.terminationStatus) }
            do { try process.run() } catch { continuation.resume(returning: -1) }
        }
    }

    private func annotate(_ obj: [String: Any]) {
        // The drawing may arrive before the next state heartbeat after a source switch.
        if let src = obj["source"] as? String, src != source { setSource(src) }
        else { refreshTarget() }
        let now = ProcessInfo.processInfo.systemUptime
        let parsed = ((obj["items"] as? [Any]) ?? []).compactMap { ($0 as? [String: Any]).flatMap { Annotation.parse($0, now: now) } }
        let replace = (obj["replace"] as? Bool) ?? true
        var next = replace ? parsed : items + parsed
        if next.count > maxItems { next = Array(next.suffix(maxItems)) }
        setItems(next)
        emit(#"{"event":"annotated","count":\#(items.count)}"#)
    }

    private func setItems(_ next: [Annotation]) {
        items = next
        canvasView.setItems(items, animated: canvas.isVisible)
        updateCanvasVisibility(fade: true)
        updateNotch()
        if items.contains(where: { $0.expires != nil }) {
            if ttlTimer == nil {
                ttlTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in
                    MainActor.assumeIsolated { self.purgeExpired() }
                }
            }
        } else {
            ttlTimer?.invalidate()
            ttlTimer = nil
        }
    }

    private func purgeExpired() {
        let now = ProcessInfo.processInfo.systemUptime
        let kept = items.filter { ($0.expires ?? .infinity) > now }
        guard kept.count != items.count else { return }
        setItems(kept)
        emit(items.isEmpty ? #"{"event":"cleared","count":0}"# : #"{"event":"annotated","count":\#(items.count)}"#)
    }

    // MARK: Target tracking

    private func setSource(_ src: String) {
        let parts = src.split(separator: ":", maxSplits: 1).map(String.init)
        var resolved = "display:1"
        var window: CGWindowID?
        if parts.count == 2, let n = UInt32(parts[1]), n > 0, parts[0] == "display" || parts[0] == "window" {
            resolved = src
            if parts[0] == "window" { window = n }
        }
        guard resolved != source else { return }
        source = resolved
        trackedWindow = window
        lastWindowRect = nil
        trackTimer?.invalidate()
        trackTimer = nil
        if window != nil {
            trackTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in
                MainActor.assumeIsolated { self.refreshTarget() }
            }
        }
        refreshTarget()
    }

    private func refreshTarget() {
        if let wid = trackedWindow {
            guard let cg = windowBounds(wid) else {
                lastWindowRect = nil
                targetRect = nil
                targetCGRect = nil
                canvas.orderOut(nil)
                return
            }
            guard cg != lastWindowRect || targetRect == nil else { return }
            lastWindowRect = cg
            let frame = cocoaRect(fromCG: cg)
            let center = NSPoint(x: frame.midX, y: frame.midY)
            let screen = NSScreen.screens.first(where: { $0.frame.contains(center) })
                ?? NSScreen.screens.max(by: { $0.frame.intersection(frame).area < $1.frame.intersection(frame).area })
            applyTarget(frame, cg: cg, screen: screen)
        } else {
            let index = Int(source.split(separator: ":").last.flatMap { Int($0) } ?? 1)
            let displays = activeDisplays()
            let id = index >= 1 && index <= displays.count ? displays[index - 1] : CGMainDisplayID()
            let screen = NSScreen.screens.first(where: { screenNumber($0) == id }) ?? NSScreen.main
            let bounds = CGDisplayBounds(id)
            applyTarget(cocoaRect(fromCG: bounds), cg: bounds, screen: screen)
        }
    }

    private func applyTarget(_ frame: NSRect, cg: CGRect, screen: NSScreen?) {
        targetCGRect = cg
        if frame != targetRect {
            targetRect = frame
            canvas.setFrame(frame, display: canvas.isVisible)
            canvasView.needsDisplay = true
        }
        updateCanvasVisibility(fade: false)
        if let screen { placeNotch(on: screen) }
    }

    private func updateCanvasVisibility(fade: Bool) {
        let show = (!items.isEmpty || canvasView.cursorShown) && targetRect != nil
        if show && !canvas.isVisible {
            if fade {
                canvas.alphaValue = 0
                canvas.orderFrontRegardless()
                NSAnimationContext.runAnimationGroup { ctx in
                    ctx.duration = 0.18
                    canvas.animator().alphaValue = 1
                }
            } else {
                canvas.alphaValue = 1
                canvas.orderFrontRegardless()
            }
        } else if !show && canvas.isVisible {
            canvas.orderOut(nil)
        }
    }

    // MARK: Notch

    private func phaseInfo() -> (String, UInt32, Bool) {
        if muted { return ("Muted", 0x94a3b8, false) }
        switch phase {
        case "listening": return ("Listening", 0x34d399, false)
        case "speaking": return ("Speaking", 0x38bdf8, true)
        case "working", "thinking": return ("Working…", 0xfbbf24, true)
        case "connecting": return ("Connecting", 0x818cf8, false)
        case "muted": return ("Muted", 0x94a3b8, false)
        case "sharing": return ("Sharing", 0x34d399, false)
        default:
            let text = phase.prefix(1).uppercased() + phase.dropFirst()
            return (text.count > 14 ? String(text.prefix(13)) + "…" : text, 0x818cf8, false)
        }
    }

    private func updateNotch() {
        let (label, color, pulse) = phaseInfo()
        let width = notchView.configure(name: botName, phase: label, color: color, pulse: pulse,
                                        muted: muted, count: items.count, control: controlMode())
        let old = notch.frame
        if abs(old.width - width) > 0.5 {
            setNotchFrame(NSRect(x: old.midX - width / 2, y: old.minY, width: width, height: notchHeight))
            if !notchUserPlaced, let screen = NSScreen.screens.first(where: { screenNumber($0) == notchScreenID }) {
                placeNotch(on: screen)
            }
        }
        notchView.needsLayout = true
        notch.invalidateShadow()
        if showNotch && hasState {
            if !notch.isVisible { notch.orderFrontRegardless() }
        } else if notch.isVisible {
            notch.orderOut(nil)
        }
    }

    private func placeNotch(on screen: NSScreen) {
        let id = screenNumber(screen)
        if id != notchScreenID {
            notchScreenID = id
            notchUserPlaced = false
        }
        guard !notchUserPlaced else { return }
        let visible = screen.visibleFrame
        let width = notch.frame.width
        setNotchFrame(NSRect(x: visible.midX - width / 2, y: visible.maxY - 10 - notchHeight,
                             width: width, height: notchHeight))
    }

    private func setNotchFrame(_ frame: NSRect) {
        placingNotch = true
        notch.setFrame(frame, display: notch.isVisible)
        placingNotch = false
        positionApproval()
    }

    // MARK: Approval strip

    /// A separate panel tucked under the pill, so the pill itself never changes height or jumps.
    private func approvalFrame(width: CGFloat) -> NSRect {
        let anchor = notch.frame
        var frame = NSRect(x: anchor.midX - width / 2, y: anchor.minY - approvalGap - approvalHeight,
                           width: width, height: approvalHeight)
        if let screen = NSScreen.screens.first(where: { screenNumber($0) == notchScreenID }) ?? NSScreen.main {
            frame = clampRect(frame, screen.visibleFrame)
        }
        return frame
    }

    private func positionApproval() {
        guard approval.isVisible else { return }
        approval.setFrame(approvalFrame(width: approval.frame.width), display: true)
    }

    private func updateApproval() {
        guard let pending = pendingApproval, hasState else {
            if approval.isVisible { approval.orderOut(nil) }
            return
        }
        let width = approvalView.configure(summary: pending.summary)
        approval.setFrame(approvalFrame(width: width), display: approval.isVisible)
        approvalView.needsLayout = true
        approval.invalidateShadow()
        if !approval.isVisible {
            approval.alphaValue = 0
            approval.orderFrontRegardless()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.18
                approval.animator().alphaValue = 1
            }
        }
    }
}

extension CGRect {
    var area: CGFloat { isNull ? 0 : width * height }
}

// MARK: Entry

signal(SIGPIPE, SIG_IGN)
MainActor.assumeIsolated {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let overlay = Overlay()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            overlay.start()
            let reader = Thread {
                while let line = readLine(strippingNewline: true) {
                    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                    DispatchQueue.main.async { MainActor.assumeIsolated { overlay.handle(trimmed) } }
                }
                // The parent closed the pipe or died: never linger.
                DispatchQueue.main.async { exit(0) }
                Thread.sleep(forTimeInterval: 0.5)
                _exit(0)
            }
            reader.start()
        }
    }
    app.run()
}
