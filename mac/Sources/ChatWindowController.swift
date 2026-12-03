// The chat window: a WKWebView that fills the window under a transparent title bar and shows Serene's page.
import AppKit
import WebKit

/// Window sizes: setup is a 3:2 landscape card, the chat a tall column like a messenger.
private let setupSize = NSSize(width: 720, height: 480)
private let chatSize = NSSize(width: 460, height: 760)
private let chatFrameName = "SereneChat"

/// The page's background (public/index.html `--bg`), so nothing flashes white while it loads.
private let background = NSColor(srgbRed: 0xf6 / 255, green: 0xf5 / 255, blue: 0xf2 / 255, alpha: 1)

@MainActor
final class ChatWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
	private let window: NSWindow
	private let webView: ChromeWebView
	private let server: ServerProcess
	private let notifier = Notifier()
	/// Origin of the running server; navigation anywhere else opens in the default browser.
	private var origin: String?
	private enum Layout { case setup, chat }
	private var layout: Layout
	/// Holds the webview, so the webview can keep its size while the window resizes around it.
	private let container = NSView()

	/// `configured` picks the first size before the page says which step it shows: setup or chat.
	init(server: ServerProcess, configured: Bool) {
		self.server = server
		layout = configured ? .chat : .setup
		let configuration = WKWebViewConfiguration()
		// Tells the page it runs in this app: it then leaves room for the window buttons (see index.html).
		configuration.userContentController.addUserScript(WKUserScript(
			source: "document.documentElement.dataset.shell = 'mac';",
			injectionTime: .atDocumentStart,
			forMainFrameOnly: true))
		webView = ChromeWebView(frame: .zero, configuration: configuration)
		window = NSWindow(
			contentRect: NSRect(origin: .zero, size: configured ? chatSize : setupSize),
			styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
			backing: .buffered,
			defer: false)
		super.init()
		// The reply resolves the page's postMessage promise; "layout" uses it to say the resize is over.
		configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "serene")

		window.title = "如心"
		window.titleVisibility = .hidden
		window.titlebarAppearsTransparent = true
		// An empty unified toolbar gives the title bar a height of 52 points, the page header's height.
		window.toolbar = NSToolbar(identifier: "serene")
		window.toolbarStyle = .unified
		window.backgroundColor = background
		window.minSize = NSSize(width: 360, height: 480)
		container.wantsLayer = true
		container.layer?.backgroundColor = background.cgColor
		webView.autoresizingMask = [.width, .height]
		container.addSubview(webView)
		window.contentView = container
		webView.frame = container.bounds
		window.delegate = self
		window.isReleasedWhenClosed = false
		if configured, window.setFrameUsingName(chatFrameName) {
			// The saved chat frame is in place.
		} else {
			window.center()
		}
		// Only the chat's frame is remembered; setup always opens at its 3:2 size.
		if configured { window.setFrameAutosaveName(chatFrameName) }
		webView.navigationDelegate = self
		webView.underPageBackgroundColor = background
		// A resized webview fills areas it has not painted yet with white for a frame; without its own
		// background those areas show the container, which has the page's color.
		webView.setValue(false, forKey: "drawsBackground")
		// A click on a notification shows the window and, if an agent's chat is open, goes back to hers.
		notifier.onOpen = { [weak self] in
			self?.present()
			self?.webView.evaluateJavaScript("window.sereneNotificationOpened?.()")
		}
	}

	/// Brings the window to the front.
	func present() {
		window.makeKeyAndOrderFront(nil)
		NSApp.activate(ignoringOtherApps: true)
	}

	/// Shows what the server is doing: a status page while it starts or after it failed, the chat once it is ready.
	func show(_ state: ServerProcess.State) {
		switch state {
		case .starting:
			origin = nil
			webView.loadHTMLString(statusPage("正在叫醒如心…", retry: false), baseURL: nil)
		case .ready(let url):
			origin = url.port.map { "\(url.scheme ?? "http")://\(url.host ?? "127.0.0.1"):\($0)" }
			webView.load(URLRequest(url: url))
		case .failed(let message):
			origin = nil
			webView.loadHTMLString(statusPage(message, retry: true), baseURL: nil)
		}
	}

	/// Reloads the chat page, or the status page when the server is not ready.
	func reload() {
		if case .ready = server.state, webView.url?.scheme == "http" {
			webView.reload()
		} else {
			show(server.state)
		}
	}

	// Closing the window hides it; the server keeps running and a click on the Dock icon shows it again.
	func windowShouldClose(_ sender: NSWindow) -> Bool {
		sender.orderOut(nil)
		return false
	}

	func webView(
		_ webView: WKWebView,
		decidePolicyFor navigationAction: WKNavigationAction,
		decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
	) {
		guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
		if url.scheme == "about" { return decisionHandler(.allow) }
		if let origin, url.absoluteString.hasPrefix(origin + "/") { return decisionHandler(.allow) }
		if url.scheme == "http" || url.scheme == "https" { NSWorkspace.shared.open(url) }
		decisionHandler(.cancel)
	}

	func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
		show(server.state)
	}

	func userContentController(
		_ userContentController: WKUserContentController,
		didReceive message: WKScriptMessage,
		replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void
	) {
		// Trust boundary: messages come from page script.
		guard let body = message.body as? [String: Any], let type = body["type"] as? String else {
			return replyHandler(nil, nil)
		}
		if type == "layout" {
			return resize(to: body["mode"] as? String == "chat" ? .chat : .setup) { [weak self] in
				// The page waits until it has laid out at this size before it shows the new step.
				let size = self?.container.bounds.size ?? .zero
				replyHandler(["width": size.width, "height": size.height], nil)
			}
		}
		if type == "choose" {
			// The + menu: a sheet on this window; the reply is the picked paths, empty when cancelled.
			return choose(folders: body["kind"] as? String == "folder") { paths in replyHandler(["paths": paths], nil) }
		}
		replyHandler(nil, nil)
		switch type {
		case "notify":
			// Only while the window is out of sight: another app in front, or the window closed or minimized.
			guard !NSApp.isActive || !window.isVisible || window.isMiniaturized else { break }
			notifier.post(title: body["title"] as? String ?? "如心", body: body["body"] as? String ?? "")
		case "attention":
			if !NSApp.isActive { NSApp.requestUserAttention(.criticalRequest) }
		case "retry":
			server.start()
		case "quit":
			// 设置 > 初始化: the server has cleared the connection; the next launch starts at setup.
			NSApp.terminate(nil)
		default:
			break
		}
	}

	/// Lets the user pick folders or files for 如心 to look at; several at once are fine.
	private func choose(folders: Bool, done: @escaping @MainActor ([String]) -> Void) {
		let panel = NSOpenPanel()
		panel.canChooseDirectories = folders
		panel.canChooseFiles = !folders
		panel.allowsMultipleSelection = true
		panel.canCreateDirectories = false
		panel.prompt = "就这些"
		panel.message = folders ? "选要让如心关注的文件夹" : "选要发给如心的文件"
		panel.beginSheetModal(for: window) { response in
			MainActor.assumeIsolated {
				done(response == .OK ? panel.urls.map(\.path) : [])
			}
		}
	}

	/// Window resize time; the page has faded its content out before and fades the new step in after.
	private static let resizeDuration: TimeInterval = 0.25

	/// Resizes the window for the page's step, keeping its center where it was, and calls `done` when it is over.
	private func resize(to next: Layout, done: @escaping @MainActor () -> Void) {
		guard next != layout, !window.styleMask.contains(.fullScreen) else { return done() }
		layout = next
		let frame = targetFrame(next)
		guard window.isVisible else {
			window.setFrame(frame, display: false)
			if next == .chat { window.setFrameAutosaveName(chatFrameName) }
			return done()
		}
		// Relaying the page out on every animation frame is what stutters; the webview keeps its old size
		// (its content is transparent by now) and takes the new one once, at the end.
		webView.autoresizingMask = []
		NSAnimationContext.runAnimationGroup({ context in
			context.duration = Self.resizeDuration
			context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
			window.animator().setFrame(frame, display: true)
		}, completionHandler: { [weak self] in
			MainActor.assumeIsolated {
				guard let self else { return done() }
				self.webView.frame = self.container.bounds
				self.webView.autoresizingMask = [.width, .height]
				if next == .chat { self.window.setFrameAutosaveName(chatFrameName) }
				done()
			}
		})
	}

	/// The window frame for a step: setup at its 3:2 size, the chat where the user last left it.
	private func targetFrame(_ next: Layout) -> NSRect {
		var frame: NSRect
		switch next {
		case .setup:
			window.setFrameAutosaveName("")
			frame = window.frameRect(forContentRect: NSRect(origin: .zero, size: setupSize))
		case .chat:
			let defaults = UserDefaults.standard
			if let saved = defaults.string(forKey: "NSWindow Frame \(chatFrameName)") {
				frame = NSRectFromString(saved.split(separator: " ").prefix(4).joined(separator: " "))
			} else {
				frame = window.frameRect(forContentRect: NSRect(origin: .zero, size: chatSize))
			}
		}
		if frame.width < 1 || frame.height < 1 { frame.size = window.frameRect(forContentRect: NSRect(origin: .zero, size: chatSize)).size }
		let center = NSPoint(x: window.frame.midX, y: window.frame.midY)
		frame.origin = NSPoint(x: center.x - frame.width / 2, y: center.y - frame.height / 2)
		if let visible = window.screen?.visibleFrame {
			frame.origin.x = min(max(frame.origin.x, visible.minX), visible.maxX - frame.width)
			frame.origin.y = min(max(frame.origin.y, visible.minY), visible.maxY - frame.height)
		}
		return frame
	}

	private func statusPage(_ message: String, retry: Bool) -> String {
		let text = message
			.replacingOccurrences(of: "&", with: "&amp;")
			.replacingOccurrences(of: "<", with: "&lt;")
			.replacingOccurrences(of: ">", with: "&gt;")
		// The bundled avatar, inlined because these pages load without a base URL.
		let avatar = Bundle.main.url(forResource: "avatar", withExtension: "png")
			.flatMap { try? Data(contentsOf: $0) }
			.map { #"<img class="avatar" src="data:image/png;base64,\#($0.base64EncodedString())" alt="">"# }
			?? #"<div class="avatar"></div>"#
		let button = retry
			? #"<button onclick="window.webkit.messageHandlers.serene.postMessage({type:'retry'})">再试一次</button>"#
			: ""
		return """
			<!doctype html><html><head><meta charset="utf-8"><style>
			html,body{height:100%;margin:0}
			body{background:#f6f5f2;color:#2b2a28;font:15px/1.6 -apple-system,"PingFang SC",sans-serif;display:flex;
			flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:0 32px;text-align:center;
			-webkit-user-select:text}
			.avatar{width:56px;height:56px;border-radius:50%;background:#5b7f6e;object-fit:cover}
			p{margin:0;color:#6f6c66;word-break:break-all}
			button{font:inherit;border:1px solid #5b7f6e;background:#5b7f6e;color:#fff;border-radius:8px;padding:6px 16px;cursor:pointer}
			</style></head><body>\(avatar)<p>\(text)</p>\(button)</body></html>
			"""
	}
}

/// A webview that drags its window from the header strip, where the title bar would be.
final class ChromeWebView: WKWebView {
	/// Height of the page header (index.html), which stands in for the title bar.
	private static let stripHeight: CGFloat = 52
	/// The header's right end holds the 会话 and 设置 buttons (12px padding + two 34px buttons + 6px gap = 86px);
	/// clicks there go to the page. Keep this wider than those buttons, or their left edges start dragging the window.
	private static let buttonArea: CGFloat = 112

	override func mouseDown(with event: NSEvent) {
		guard let window, !window.styleMask.contains(.fullScreen), inDragStrip(event) else {
			return super.mouseDown(with: event)
		}
		if event.clickCount == 2 {
			window.performZoom(nil)
		} else {
			window.performDrag(with: event)
		}
	}

	private func inDragStrip(_ event: NSEvent) -> Bool {
		let point = convert(event.locationInWindow, from: nil)
		let top = isFlipped ? point.y : bounds.height - point.y
		return top < Self.stripHeight && point.x < bounds.width - Self.buttonArea
	}
}
