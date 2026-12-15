// Floating call pill plus a click-through annotation layer over the shared screen or window.
// core.py drives it with newline-delimited JSON on stdin and reads JSON events from stdout.
// Build: swiftc -O -framework AppKit -framework CoreGraphics -framework QuartzCore scripts/screen_overlay.swift -o bin/screen-overlay
//
// Commands:  {"cmd":"state","bot_name":"Agent","phase":"listening","muted":false,"source":"display:1","sharing":true,"show_notch":true}
//            {"cmd":"annotate","source":"display:1","replace":true,"items":[{"kind":"circle","box":[ymin,xmin,ymax,xmax],"label":"Click here","color":"cyan","ttl_sec":0}]}
//            {"cmd":"clear"}  {"cmd":"ping"}  {"cmd":"quit"}
// Events:    {"event":"ready"}  {"event":"annotated","count":N}  {"event":"cleared","count":0}
//            {"event":"action","action":"toggle_mute"|"clear_annotations"|"stop_call"}
// Coordinates in annotations are normalized 0 to 1000 over the shared target, origin top left.
// The process exits on stdin EOF, on quit, and after 45 seconds without any command.
import AppKit
import CoreGraphics
import Foundation
import QuartzCore

let idleLimit: TimeInterval = 45
let maxItems = 20
let notchHeight: CGFloat = 38
let notchMinWidth: CGFloat = 240
let notchMaxWidth: CGFloat = 340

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

final class NotchView: NSView {
    let dot = CALayer()
    let halo = CALayer()
    let label = NSTextField(labelWithString: "")
    let clearButton = PillButton(symbol: "eraser.fill", fallback: "sparkles", tooltip: "Clear drawings")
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
        [clearButton, muteButton, endButton].forEach(addSubview)
    }

    required init?(coder: NSCoder) { nil }

    override var mouseDownCanMoveWindow: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    /// Applies the content and returns the pill width it wants.
    func configure(name: String, phase: String, color: UInt32, pulse: Bool, muted: Bool, count: Int) -> CGFloat {
        let shortName = name.count > 14 ? String(name.prefix(13)) + "…" : name
        let text = NSMutableAttributedString(string: shortName, attributes: [
            .font: NSFont.systemFont(ofSize: 12.5, weight: .bold), .foregroundColor: NSColor.white])
        text.append(NSAttributedString(string: " · ", attributes: [
            .font: NSFont.systemFont(ofSize: 12.5, weight: .regular), .foregroundColor: NSColor(white: 1, alpha: 0.45)]))
        text.append(NSAttributedString(string: phase, attributes: [
            .font: NSFont.systemFont(ofSize: 12.5, weight: .medium), .foregroundColor: NSColor(white: 1, alpha: 0.8)]))
        label.attributedStringValue = text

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
        return min(notchMaxWidth, max(notchMinWidth, total))
    }

    private func clearWidth() -> CGFloat {
        guard !clearButton.isHidden else { return 0 }
        return max(28, ceil(clearButton.attributedTitle.size().width) + 36)
    }

    private func buttonsWidth() -> CGFloat {
        let clear = clearWidth()
        return 28 + 5 + 28 + (clear > 0 ? clear + 5 : 0)
    }

    override func layout() {
        super.layout()
        let h = bounds.height, size: CGFloat = 28, y = (h - size) / 2
        var x = bounds.width - 5 - size
        endButton.frame = NSRect(x: x, y: y, width: size, height: size)
        x -= 5 + size
        muteButton.frame = NSRect(x: x, y: y, width: size, height: size)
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

final class AnnotationCanvasView: NSView {
    var items: [Annotation] = []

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

@MainActor
final class Overlay {
    let notch: OverlayPanel
    let notchView: NotchView
    let canvas: OverlayPanel
    let canvasView: AnnotationCanvasView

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
    }

    func start() {
        notchView.muteButton.onClick = { emit(#"{"event":"action","action":"toggle_mute"}"#) }
        notchView.clearButton.onClick = { [unowned self] in
            self.setItems([])
            emit(#"{"event":"action","action":"clear_annotations"}"#)
        }
        notchView.endButton.onClick = { emit(#"{"event":"action","action":"stop_call"}"#) }

        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification,
                                               object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { self.lastWindowRect = nil; self.refreshTarget() }
        }
        NotificationCenter.default.addObserver(forName: NSWindow.didMoveNotification, object: notch, queue: .main) { _ in
            MainActor.assumeIsolated { if !self.placingNotch { self.notchUserPlaced = true } }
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
        case "clear":
            setItems([])
            emit(#"{"event":"cleared","count":0}"#)
        case "quit": exit(0)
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
        updateNotch()
        updateCanvasVisibility(fade: true)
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
                canvas.orderOut(nil)
                return
            }
            guard cg != lastWindowRect || targetRect == nil else { return }
            lastWindowRect = cg
            let frame = cocoaRect(fromCG: cg)
            let center = NSPoint(x: frame.midX, y: frame.midY)
            let screen = NSScreen.screens.first(where: { $0.frame.contains(center) })
                ?? NSScreen.screens.max(by: { $0.frame.intersection(frame).area < $1.frame.intersection(frame).area })
            applyTarget(frame, screen: screen)
        } else {
            let index = Int(source.split(separator: ":").last.flatMap { Int($0) } ?? 1)
            let displays = activeDisplays()
            let id = index >= 1 && index <= displays.count ? displays[index - 1] : CGMainDisplayID()
            let screen = NSScreen.screens.first(where: { screenNumber($0) == id }) ?? NSScreen.main
            applyTarget(cocoaRect(fromCG: CGDisplayBounds(id)), screen: screen)
        }
    }

    private func applyTarget(_ frame: NSRect, screen: NSScreen?) {
        if frame != targetRect {
            targetRect = frame
            canvas.setFrame(frame, display: canvas.isVisible)
            canvasView.needsDisplay = true
        }
        updateCanvasVisibility(fade: false)
        if let screen { placeNotch(on: screen) }
    }

    private func updateCanvasVisibility(fade: Bool) {
        let show = !items.isEmpty && targetRect != nil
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
                                        muted: muted, count: items.count)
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
