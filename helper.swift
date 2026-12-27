// Native half of screen-bridge: lists windows, captures frames, posts input.
// Speaks JSON lines on stdin/stdout. Exits, releasing any held button, when stdin closes.
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// Must match the <title> in index.html. Used to keep the mirror from capturing or clicking itself.
let mirrorTitle = "⧉ Screen Bridge"

struct Failure: Error {
    let code: String
    let message: String
    init(_ code: String, _ message: String) { self.code = code; self.message = message }
}

struct Event: Decodable {
    let type: String
    var x: Double?, y: Double?, dx: Double?, dy: Double?
    var button: String?, count: Int?, key: String?, text: String?, modifiers: [String]?
}

struct Request: Decodable {
    let id: Int
    let cmd: String
    var target: String?, app: String?, events: [Event]?
}

// MARK: - Windows

struct Win {
    let id: UInt32, pid: Int32, layer: Int, alpha: Double, bounds: CGRect, title: String, onscreen: Bool
    var isMirror: Bool { title.contains(mirrorTitle) }
}

/// Front-to-back when `.optionOnScreenOnly` is used.
func windows(_ options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]) -> [Win] {
    parse(CGWindowListCopyWindowInfo(options, 0))
}

/// Looks one window up by ID, including minimised ones and those on other Spaces.
func window(_ id: UInt32) -> Win? {
    var value = UnsafeRawPointer(bitPattern: UInt(id)) // the API wants raw IDs, not CFNumbers
    guard let ids = CFArrayCreate(nil, &value, 1, nil) else { return nil }
    return parse(CGWindowListCreateDescriptionFromArray(ids)).first
}

func parse(_ raw: CFArray?) -> [Win] {
    (raw as? [[String: Any]] ?? []).compactMap { entry in
        guard let id = entry[kCGWindowNumber as String] as? UInt32,
              let pid = entry[kCGWindowOwnerPID as String] as? Int32,
              let layer = entry[kCGWindowLayer as String] as? Int,
              let alpha = entry[kCGWindowAlpha as String] as? Double, alpha > 0,
              let dict = entry[kCGWindowBounds as String] as? [String: Any],
              let bounds = CGRect(dictionaryRepresentation: dict as CFDictionary),
              bounds.width > 1, bounds.height > 1 else { return nil }
        return Win(id: id, pid: pid, layer: layer, alpha: alpha, bounds: bounds,
                   title: entry[kCGWindowName as String] as? String ?? "",
                   onscreen: entry[kCGWindowIsOnscreen as String] as? Bool ?? false)
    }
}

func displays() -> [CGDirectDisplayID] {
    var count: UInt32 = 0
    var ids = [CGDirectDisplayID](repeating: 0, count: 16)
    guard CGGetActiveDisplayList(16, &ids, &count) == .success else { return [] }
    return Array(ids.prefix(Int(count)))
}

func matchesApp(_ app: NSRunningApplication, _ wanted: String) -> Bool {
    [app.bundleIdentifier, app.localizedName].contains { $0?.caseInsensitiveCompare(wanted) == .orderedSame }
}

func listTargets() -> [String: Any] {
    let front = windows().map(\.id)
    let order = Dictionary(uniqueKeysWithValues: front.enumerated().map { ($1, $0) })
    let found = windows([.optionAll, .excludeDesktopElements])
        .filter { $0.layer == 0 && !$0.isMirror && ($0.onscreen || !$0.title.isEmpty) && $0.bounds.width >= 40 && $0.bounds.height >= 40 }
        .sorted { (order[$0.id] ?? .max, $0.id) < (order[$1.id] ?? .max, $1.id) }
        .compactMap { win -> [String: Any]? in
            guard let app = NSRunningApplication(processIdentifier: win.pid), app.activationPolicy == .regular else { return nil }
            return ["target": "window:\(win.id)", "app": app.localizedName ?? "", "bundleId": app.bundleIdentifier ?? "",
                    "title": win.title, "onscreen": win.onscreen]
        }
    let screens = displays().map { id -> [String: Any] in
        let size = CGDisplayBounds(id).size
        return ["target": "screen:\(id)", "main": id == CGMainDisplayID(), "width": size.width, "height": size.height]
    }
    return ["windows": found, "screens": screens]
}

enum Target {
    case window(Win)
    case screen(CGDirectDisplayID)

    var origin: CGPoint {
        switch self {
        case .window(let win): return win.bounds.origin
        case .screen(let id): return CGDisplayBounds(id).origin
        }
    }
}

func resolve(_ request: Request) throws -> Target {
    let parts = (request.target ?? "").split(separator: ":")
    guard parts.count == 2, let id = UInt32(parts[1]) else { throw Failure("invalid", "Bad target") }
    if parts[0] == "screen" {
        guard displays().contains(id) else { throw Failure("gone", "That screen is no longer connected") }
        return .screen(id)
    }
    guard parts[0] == "window", let win = window(id),
          let app = NSRunningApplication(processIdentifier: win.pid) else { throw Failure("gone", "That window is closed") }
    if let wanted = request.app, !matchesApp(app, wanted) { throw Failure("gone", "That window does not belong to \(wanted)") }
    if win.isMirror { throw Failure("invalid", "The mirror cannot mirror itself") }
    return .window(win)
}

// MARK: - Accessibility

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func elementAttribute(_ element: AXUIElement, _ name: String) -> AXUIElement? {
    guard let value = attribute(element, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

func axApp(_ pid: Int32) -> AXUIElement {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.5)
    return app
}

// Private but long-stable symbol: the only exact way to pair an AX window with a CGWindowID.
typealias WindowIDReader = @convention(c) (AXUIElement, UnsafeMutablePointer<UInt32>) -> Int32
let readWindowID: WindowIDReader? = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow")
    .map { unsafeBitCast($0, to: WindowIDReader.self) }

func windowID(_ element: AXUIElement) -> UInt32? {
    var id: UInt32 = 0
    guard let readWindowID, readWindowID(element, &id) == 0, id != 0 else { return nil }
    return id
}

func axWindows(_ pid: Int32) -> [AXUIElement]? {
    attribute(axApp(pid), kAXWindowsAttribute) as? [AXUIElement]
}

var standardCache: [Int32: (at: Date, ids: Set<UInt32>)] = [:]

/// Ordinary, independent windows of an app, as opposed to sheets, dialogs and popovers.
func standardWindows(_ pid: Int32) -> Set<UInt32> {
    if let hit = standardCache[pid], Date().timeIntervalSince(hit.at) < 1 { return hit.ids }
    guard let all = axWindows(pid) else { return standardCache[pid]?.ids ?? [] }
    let ids = Set(all.filter { attribute($0, kAXSubroleAttribute) as? String == kAXStandardWindowSubrole }.compactMap(windowID))
    standardCache[pid] = (Date(), ids)
    return ids
}

/// Menus, sheets, dialogs and popovers the app is showing in front of `win`.
func overlays(of win: Win, in onscreen: [Win]) -> [Win] {
    guard let index = onscreen.firstIndex(where: { $0.id == win.id }) else { return [] }
    let ahead = onscreen[..<index].filter { $0.pid == win.pid && !$0.isMirror }
    let statusItems = 24...25
    let candidates = ahead.filter { $0.layer > 0 ? !statusItems.contains($0.layer) : $0.bounds.intersects(win.bounds) }
    guard candidates.contains(where: { $0.layer <= 0 }) else { return candidates }
    let standard = standardWindows(win.pid)
    return candidates.filter { $0.layer > 0 || !standard.contains($0.id) }
}

// MARK: - Capture

var shareable: (windows: [UInt32: SCWindow], displays: [UInt32: SCDisplay]) = ([:], [:])

func refreshShareable() async throws {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    shareable = (Dictionary(content.windows.map { ($0.windowID, $0) }, uniquingKeysWith: { a, _ in a }),
                 Dictionary(content.displays.map { ($0.displayID, $0) }, uniquingKeysWith: { a, _ in a }))
}

func scWindows(_ wanted: [Win]) async throws -> [SCWindow] {
    if wanted.contains(where: { shareable.windows[$0.id]?.frame.size != $0.bounds.size }) { try await refreshShareable() }
    return wanted.compactMap { shareable.windows[$0.id] }
}

func scDisplay(_ id: CGDirectDisplayID) async throws -> SCDisplay {
    if shareable.displays[id]?.frame != CGDisplayBounds(id) { try await refreshShareable() }
    guard let display = shareable.displays[id] else { throw Failure("gone", "That screen is no longer available") }
    return display
}

func encode(_ image: CGImage) throws -> String {
    let data = NSMutableData()
    guard let output = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { throw Failure("internal", "JPEG encoder unavailable") }
    CGImageDestinationAddImage(output, image, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
    guard CGImageDestinationFinalize(output) else { throw Failure("internal", "JPEG encoding failed") }
    return (data as Data).base64EncodedString()
}

func frame(_ target: Target) async throws -> [String: Any] {
    guard CGPreflightScreenCaptureAccess() else { throw Failure("permission", "Screen Recording permission is missing") }
    let config = SCStreamConfiguration()
    config.showsCursor = true
    var region: CGRect
    let filter: SCContentFilter

    switch target {
    case .screen(let id):
        region = CGDisplayBounds(id)
        filter = SCContentFilter(display: try await scDisplay(id), excludingWindows: try await scWindows(windows().filter(\.isMirror)))
    case .window(let win):
        region = win.bounds
        let extra = overlays(of: win, in: windows())
        let captured = try await scWindows([win] + extra)
        guard let main = captured.first(where: { $0.windowID == win.id }) else { throw Failure("gone", "That window is closed") }
        if extra.isEmpty {
            config.ignoreShadowsSingleWindow = true
            if #available(macOS 14.2, *) { config.includeChildWindows = false }
            filter = SCContentFilter(desktopIndependentWindow: main)
        } else {
            // Menus can hang outside the window, so the visible region grows to hold them.
            // A closing menu fades first; ignoring it then keeps the picture from shifting under a late click.
            for menu in extra where menu.layer > 0 && menu.alpha > 0.95 { region = region.union(menu.bounds) }
            func area(_ id: CGDirectDisplayID) -> CGFloat {
                let part = CGDisplayBounds(id).intersection(win.bounds)
                return part.isNull ? 0 : part.width * part.height
            }
            guard let id = displays().max(by: { area($0) < area($1) }) else { throw Failure("gone", "No screen available") }
            let bounds = CGDisplayBounds(id)
            region = region.intersection(bounds)
            guard !region.isEmpty else { throw Failure("gone", "That window is off screen") }
            filter = SCContentFilter(display: try await scDisplay(id), including: captured)
            config.sourceRect = region.offsetBy(dx: -bounds.minX, dy: -bounds.minY)
        }
    }

    let scale = min(CGFloat(filter.pointPixelScale), 2400 / max(region.width, region.height))
    config.width = max(1, Int(region.width * scale))
    config.height = max(1, Int(region.height * scale))
    let image: CGImage
    do {
        image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    } catch {
        if case .window(let win) = target, !win.onscreen { throw Failure("hidden", "That window is minimised or on another desktop. Use Bring to front") }
        throw error
    }
    let jpeg = try await Task.detached { try encode(image) }.value // off the main thread, so typing does not stall
    // Offsets are relative to the target, so a click still lands if the window moved after this frame.
    return ["jpeg": jpeg,
            "region": [region.minX - target.origin.x, region.minY - target.origin.y, region.width, region.height]]
}

// MARK: - Focus

func pause(_ ms: UInt64) async { try? await Task.sleep(nanoseconds: ms * 1_000_000) }

func frontPid() -> Int32? { NSWorkspace.shared.frontmostApplication?.processIdentifier }

/// Launcher panels (Spotlight, Raycast) take the keyboard without becoming the frontmost app.
func keyboardPid() -> Int32? {
    let system = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(system, 0.25)
    guard let app = elementAttribute(system, kAXFocusedApplicationAttribute) else { return frontPid() }
    var pid: Int32 = 0
    return AXUIElementGetPid(app, &pid) == .success ? pid : frontPid()
}

func hasKeyboard(_ win: Win) -> Bool {
    guard frontPid() == win.pid, keyboardPid() == win.pid else { return false }
    let onscreen = windows()
    let accepted = Set([win.id] + overlays(of: win, in: onscreen).map(\.id))
    if let focused = elementAttribute(axApp(win.pid), kAXFocusedWindowAttribute), let id = windowID(focused) { return accepted.contains(id) }
    return onscreen.first { $0.pid == win.pid && $0.layer == 0 }.map { accepted.contains($0.id) } ?? false
}

func isExposed(_ win: Win, at point: CGPoint) -> Bool {
    guard frontPid() == win.pid else { return false }
    let onscreen = windows()
    guard let hit = onscreen.first(where: { $0.bounds.contains(point) }) else { return false }
    if hit.pid == win.pid { return hit.id == win.id || overlays(of: win, in: onscreen).contains { $0.id == hit.id } }
    // Something else is on top, but it may be a click-through overlay. Ask what would really be hit.
    guard win.bounds.contains(point) else { return false }
    var element: AXUIElement?
    var pid: Int32 = 0
    let system = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(system, 0.25)
    guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &element) == .success, let element,
          AXUIElementGetPid(element, &pid) == .success else { return false }
    return pid == win.pid
}

func focus(_ win: Win) async throws {
    guard let app = NSRunningApplication(processIdentifier: win.pid) else { throw Failure("gone", "That app has quit") }
    let element = axApp(win.pid)
    if app.isHidden { app.unhide() }
    let deadline = Date().addingTimeInterval(2.5)
    var attempt = 0
    var last: CGRect?
    repeat {
        // Retried because a window on another Space only appears in AX after the app activates.
        if attempt % 10 == 0 {
            let match = axWindows(win.pid)?.first { windowID($0) == win.id }
            if let match {
                if attribute(match, kAXMinimizedAttribute) as? Bool == true {
                    AXUIElementSetAttributeValue(match, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                }
                AXUIElementSetAttributeValue(match, kAXMainAttribute as CFString, kCFBooleanTrue)
                AXUIElementPerformAction(match, kAXRaiseAction as CFString)
            }
            app.activate()
            AXUIElementSetAttributeValue(element, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        }
        attempt += 1
        await pause(30)
        // Restoring from the Dock is animated, and a click aimed mid-flight would miss.
        let now = window(win.id)
        if let now, now.onscreen, now.bounds == last, hasKeyboard(now) { return }
        last = now?.bounds
    } while Date() < deadline
    throw Failure("focus", "Could not bring that window to the front")
}

/// Input is only posted once the exact window is verified to be the one receiving it.
func prepare(_ request: Request, at relative: CGPoint?) async throws -> CGPoint {
    var target = try resolve(request)
    func absolute() -> CGPoint { CGPoint(x: target.origin.x + (relative?.x ?? 0), y: target.origin.y + (relative?.y ?? 0)) }
    switch target {
    case .window(let win):
        func ready(_ win: Win) -> Bool { relative == nil ? hasKeyboard(win) : isExposed(win, at: absolute()) }
        if ready(win) { return absolute() }
        try await focus(win)
        for _ in 0..<40 {
            target = try resolve(request) // it may have moved while being restored
            if case .window(let current) = target, ready(current) { return absolute() }
            await pause(30)
        }
        throw Failure("blocked", relative == nil ? "That window does not have keyboard focus" : "Another window is covering that point")
    case .screen(let id):
        guard relative != nil else {
            let front = windows().first { $0.pid == keyboardPid() && $0.layer == 0 }
            if front?.isMirror == true { throw Failure("blocked", "The mirror itself has focus. Click an app in the mirror first") }
            return absolute()
        }
        let point = absolute()
        guard CGDisplayBounds(id).contains(point) else { throw Failure("invalid", "That point is outside the screen") }
        let stack = windows().filter { $0.bounds.contains(point) }
        guard stack.first?.isMirror == true else { return point }
        // The capture hides the mirror, so act on what the user sees beneath it.
        if let below = stack.first(where: { !$0.isMirror && $0.layer == 0 }) {
            try await focus(below)
            if windows().first(where: { $0.bounds.contains(point) })?.isMirror == false { return point }
        }
        throw Failure("blocked", "The mirror's own browser window covers that point. Move it aside")
    }
    return absolute()
}

// MARK: - Input

let source = CGEventSource(stateID: .privateState) // ignores modifiers the user is physically holding
var held: (button: String, point: CGPoint)?

func flags(_ names: [String]?) -> CGEventFlags {
    var out: CGEventFlags = []
    for name in names ?? [] {
        switch name {
        case "cmd": out.insert(.maskCommand)
        case "shift": out.insert(.maskShift)
        case "alt": out.insert(.maskAlternate)
        case "ctrl": out.insert(.maskControl)
        default: break
        }
    }
    return out
}

func mouse(_ phase: String, _ button: String, _ point: CGPoint, _ count: Int, _ modifiers: CGEventFlags) {
    let kinds: [String: (down: CGEventType, drag: CGEventType, up: CGEventType, button: CGMouseButton)] = [
        "left": (.leftMouseDown, .leftMouseDragged, .leftMouseUp, .left),
        "right": (.rightMouseDown, .rightMouseDragged, .rightMouseUp, .right),
        "middle": (.otherMouseDown, .otherMouseDragged, .otherMouseUp, .center)
    ]
    let kind = kinds[button] ?? kinds["left"]!
    let type = phase == "down" ? kind.down : phase == "up" ? kind.up : phase == "drag" ? kind.drag : .mouseMoved
    guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: kind.button) else { return }
    event.flags = modifiers
    if phase != "move" { event.setIntegerValueField(.mouseEventClickState, value: Int64(count)) }
    event.post(tap: .cghidEventTap)
}

func release() {
    guard let button = held else { return }
    mouse("up", button.button, button.point, 1, [])
    held = nil
}

let namedKeys: [String: Int] = [
    "Enter": kVK_Return, "Tab": kVK_Tab, "Escape": kVK_Escape, "Backspace": kVK_Delete, "Delete": kVK_ForwardDelete, " ": kVK_Space,
    "ArrowLeft": kVK_LeftArrow, "ArrowRight": kVK_RightArrow, "ArrowUp": kVK_UpArrow, "ArrowDown": kVK_DownArrow,
    "Home": kVK_Home, "End": kVK_End, "PageUp": kVK_PageUp, "PageDown": kVK_PageDown,
    "F1": kVK_F1, "F2": kVK_F2, "F3": kVK_F3, "F4": kVK_F4, "F5": kVK_F5, "F6": kVK_F6,
    "F7": kVK_F7, "F8": kVK_F8, "F9": kVK_F9, "F10": kVK_F10, "F11": kVK_F11, "F12": kVK_F12
]

/// Characters the current keyboard layout can type, so apps that read key codes see the real key.
func layoutKeys() -> [Character: (code: Int, flags: CGEventFlags)] {
    guard let input = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
          let pointer = TISGetInputSourceProperty(input, kTISPropertyUnicodeKeyLayoutData) else { return [:] }
    let data = Unmanaged<CFData>.fromOpaque(pointer).takeUnretainedValue() as Data
    var out: [Character: (code: Int, flags: CGEventFlags)] = [:]
    let states: [(UInt32, CGEventFlags)] = [(0, []), (UInt32(shiftKey >> 8), .maskShift), (UInt32(optionKey >> 8), .maskAlternate),
                                            (UInt32((shiftKey | optionKey) >> 8), [.maskShift, .maskAlternate])]
    data.withUnsafeBytes { raw in
        guard let layout = raw.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return }
        for (state, modifiers) in states {
            for code in 0..<51 { // main block only: beyond it are the keypad and function keys
                var dead: UInt32 = 0, length = 0
                var chars = [UniChar](repeating: 0, count: 4)
                let status = UCKeyTranslate(layout, UInt16(code), UInt16(kUCKeyActionDown), state, UInt32(LMGetKbdType()), 0, &dead, 4, &length, &chars)
                guard status == noErr, dead == 0, length > 0 else { continue }
                let text = String(utf16CodeUnits: chars, count: length)
                if text.count == 1, let char = text.first, out[char] == nil { out[char] = (code, modifiers) }
            }
        }
    }
    return out
}

/// With `pid`, keys go straight to that app, so they cannot leak if another app takes focus between check and post.
func press(_ code: Int, _ modifiers: CGEventFlags, text: String? = nil, to pid: Int32?) async throws {
    guard let down = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: true),
          let up = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: false) else { throw Failure("internal", "Could not create key event") }
    var all = modifiers
    if (kVK_LeftArrow...kVK_UpArrow).contains(code) { all.formUnion([.maskNumericPad, .maskSecondaryFn]) }
    else if code >= kVK_F5 { all.insert(.maskSecondaryFn) }
    for event in [down, up] {
        event.flags = all
        if let text {
            let units = Array(text.utf16)
            event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
        }
        if let pid { event.postToPid(pid) } else { event.post(tap: .cghidEventTap) }
    }
    await pause(3) // keeps long text from outrunning slow apps
}

func perform(_ event: Event, _ request: Request) async throws {
    let modifiers = flags(event.modifiers)
    let button = event.button ?? "left"
    let count = event.count ?? 1
    let relative = CGPoint(x: event.x ?? 0, y: event.y ?? 0)
    var pid: Int32?
    if case .window(let win) = try resolve(request) { pid = win.pid }

    switch event.type {
    case "click", "down":
        release()
        let point = try await prepare(request, at: relative)
        mouse("move", button, point, 0, modifiers)
        await pause(10)
        mouse("down", button, point, count, modifiers)
        held = (button, point)
        await pause(20)
        if event.type == "click" {
            mouse("up", button, point, count, modifiers)
            held = nil
        }
    case "move":
        if let current = held {
            // A drag may legitimately leave the window, so only its start is verified.
            let origin = try resolve(request).origin
            let point = CGPoint(x: origin.x + relative.x, y: origin.y + relative.y)
            mouse("drag", current.button, point, 1, modifiers)
            held = (current.button, point)
        } else {
            mouse("move", button, try await prepare(request, at: relative), 0, modifiers)
        }
        await pause(8)
    case "up":
        guard let current = held else { return }
        let origin = try resolve(request).origin
        mouse("up", current.button, CGPoint(x: origin.x + relative.x, y: origin.y + relative.y), count, modifiers)
        held = nil
    case "focus":
        _ = try await prepare(request, at: nil)
    case "scroll":
        let point = try await prepare(request, at: relative)
        mouse("move", button, point, 0, modifiers)
        guard let wheel = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
                                  wheel1: Int32(-(event.dy ?? 0)), wheel2: Int32(-(event.dx ?? 0)), wheel3: 0) else { return }
        wheel.location = point
        wheel.flags = modifiers
        wheel.post(tap: .cghidEventTap)
    case "key":
        guard let key = event.key else { throw Failure("invalid", "Missing key") }
        let lowered = Character(key.count == 1 ? key.lowercased() : " ")
        guard let code = namedKeys[key] ?? (key.count == 1 ? layoutKeys()[lowered]?.code : nil) else { throw Failure("invalid", "Unsupported key \(key)") }
        _ = try await prepare(request, at: nil)
        try await press(code, modifiers, to: pid)
    case "text":
        let keys = layoutKeys()
        var front: Int32?
        for (index, char) in (event.text ?? "").replacingOccurrences(of: "\r\n", with: "\n").enumerated() {
            // Rechecked as it goes: if the user switches app midway, the rest must not land there.
            if index % 16 == 0 {
                _ = try await prepare(request, at: nil)
                front = frontPid()
            } else if frontPid() != front { throw Failure("blocked", "Focus changed while typing") }
            if char == "\n" || char == "\r" { try await press(kVK_Return, [], to: pid) }
            else if char == "\t" { try await press(kVK_Tab, [], to: pid) }
            else { try await press(keys[char]?.code ?? 0, keys[char]?.flags ?? [], text: String(char), to: pid) }
        }
    default:
        throw Failure("invalid", "Unknown event \(event.type)")
    }
}

func input(_ request: Request) async throws -> [String: Any] {
    guard AXIsProcessTrusted() else { throw Failure("permission", "Accessibility permission is missing") }
    do {
        for event in request.events ?? [] { try await perform(event, request) }
    } catch {
        release()
        throw error
    }
    return ["held": held != nil]
}

// MARK: - Main loop

func reply(_ id: Int, _ body: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: body.merging(["id": id]) { $1 }) else { return }
    data.append(10)
    FileHandle.standardOutput.write(data)
}

@MainActor func handle(_ request: Request) async {
    do {
        let data: Any
        switch request.cmd {
        case "permissions":
            data = ["screen": CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess(),
                    "accessibility": AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)]
        case "list": data = listTargets()
        case "frame": data = try await frame(try resolve(request))
        case "input": data = try await input(request)
        case "release": release(); data = [:] as [String: Any]
        default: throw Failure("invalid", "Unknown command")
        }
        reply(request.id, ["data": data])
    } catch let error as Failure {
        reply(request.id, ["code": error.code, "error": error.message])
    } catch {
        reply(request.id, ["code": "internal", "error": error.localizedDescription])
    }
}

signal(SIGINT, SIG_IGN) // Ctrl-C reaches the whole group; the parent closes stdin so cleanup still runs
signal(SIGPIPE, SIG_IGN)
NSApplication.shared.setActivationPolicy(.prohibited)

let (inputs, inputQueue) = AsyncStream.makeStream(of: Request.self)
Task { @MainActor in for await request in inputs { await handle(request) } }

Thread.detachNewThread {
    while let line = readLine() {
        guard let request = try? JSONDecoder().decode(Request.self, from: Data(line.utf8)) else { continue }
        // Input stays strictly ordered; captures may overlap it.
        if request.cmd == "input" || request.cmd == "release" { inputQueue.yield(request) }
        else { Task { @MainActor in await handle(request) } }
    }
    DispatchQueue.main.async { release(); exit(0) }
}
NSApplication.shared.run()
