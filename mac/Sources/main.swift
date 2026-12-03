// Entry point of the 如心 macOS app.
import AppKit

// Top-level code runs on the main thread, but Swift 5 mode does not treat it as main-actor isolated.
MainActor.assumeIsolated {
	let app = NSApplication.shared
	let delegate = AppDelegate()
	app.delegate = delegate
	app.setActivationPolicy(.regular)
	app.run()
}
