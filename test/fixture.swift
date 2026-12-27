// A small app with one of each control. Reports what it received as JSON lines on stdout.
import AppKit
func report(_ event: String, _ value: Any = "") {
    var data = try! JSONSerialization.data(withJSONObject: ["event": event, "value": value]); data.append(10)
    FileHandle.standardOutput.write(data)
}
final class Pad: NSView {
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func draw(_ rect: NSRect) { NSColor.systemBlue.setFill(); bounds.fill() }
    func at(_ e: NSEvent) -> [Int] { let p = convert(e.locationInWindow, from: nil); return [Int(p.x.rounded()), Int(p.y.rounded())] }
    override func mouseDown(with e: NSEvent) { report("down", at(e) + [e.clickCount]) }
    override func mouseDragged(with e: NSEvent) { report("drag", at(e)) }
    override func mouseUp(with e: NSEvent) { report("up", at(e)) }
    override func rightMouseDown(with e: NSEvent) { report("right", at(e)) }
    override func scrollWheel(with e: NSEvent) { report("scroll", [Int(e.scrollingDeltaX), Int(e.scrollingDeltaY)]) }
}
final class Flipped: NSView { override var isFlipped: Bool { true } }
final class Delegate: NSObject, NSApplicationDelegate, NSTextViewDelegate {
    var window: NSWindow!, second: NSWindow!, sheet: NSWindow!, text: NSTextView!
    func applicationDidFinishLaunching(_ n: Notification) {
        let screen = NSScreen.main!.visibleFrame
        window = NSWindow(contentRect: NSRect(x: screen.minX + 200, y: screen.maxY - 520, width: 500, height: 400), styleMask: [.titled, .resizable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "Fixture One"
        let root = Flipped(); window.contentView = root
        text = NSTextView(frame: NSRect(x: 0, y: 0, width: 500, height: 100)); text.delegate = self; text.backgroundColor = .white; text.textColor = .black
        text.isAutomaticQuoteSubstitutionEnabled = false; text.isAutomaticTextReplacementEnabled = false; text.isAutomaticSpellingCorrectionEnabled = false; text.isAutomaticDashSubstitutionEnabled = false
        let pad = Pad(frame: NSRect(x: 0, y: 100, width: 500, height: 200))
        let menu = NSPopUpButton(frame: NSRect(x: 20, y: 310, width: 150, height: 30)); menu.addItems(withTitles: (1...12).map { "Item \($0)" }); menu.target = self; menu.action = #selector(picked(_:))
        let open = NSButton(title: "Sheet", target: self, action: #selector(openSheet)); open.frame = NSRect(x: 200, y: 310, width: 100, height: 30)
        for view in [text!, pad, menu, open] { root.addSubview(view) }
        second = NSWindow(contentRect: window.frame.offsetBy(dx: 60, dy: -60), styleMask: [.titled], backing: .buffered, defer: false)
        second.title = "Fixture Two"; second.isReleasedWhenClosed = false
        let other = Pad(); second.contentView = other
        window.makeKeyAndOrderFront(nil)
        let main = NSMenu(), item = NSMenuItem(), edit = NSMenu(title: "Edit"); main.addItem(NSMenuItem()); main.addItem(item); item.submenu = edit
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"); NSApp.mainMenu = main
        NSApp.activate(ignoringOtherApps: true)
        report("ready")
        Thread.detachNewThread { while let line = readLine() { DispatchQueue.main.async { self.command(line) } }; exit(0) }
    }
    func command(_ line: String) {
        switch line {
        case "second": second.makeKeyAndOrderFront(nil)
        case "unsecond": second.orderOut(nil); window.makeKeyAndOrderFront(nil)
        case "move": window.setFrameOrigin(NSPoint(x: window.frame.minX + 40, y: window.frame.minY - 30))
        case "resize": window.setContentSize(NSSize(width: 560, height: 420))
        case "minimize": window.miniaturize(nil)
        case "clear": text.string = ""
        case "close": window.close()
        default: break
        }
        report("done", line)
    }
    func textDidChange(_ n: Notification) { report("text", text.string) }
    @objc func picked(_ b: NSPopUpButton) { report("picked", b.titleOfSelectedItem ?? "") }
    @objc func openSheet() {
        sheet = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
        let ok = NSButton(title: "Done", target: self, action: #selector(closeSheet)); ok.frame = NSRect(x: 100, y: 40, width: 100, height: 30)
        sheet.contentView!.addSubview(ok); window.beginSheet(sheet); report("sheet")
    }
    @objc func closeSheet() { window.endSheet(sheet); sheet.orderOut(nil); report("sheetClosed") }
}
let app = NSApplication.shared; app.setActivationPolicy(.regular); let delegate = Delegate(); app.delegate = delegate; app.run()
