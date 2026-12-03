// App lifecycle: starts the server and the chat window, keeps running when the window is closed, stops the server on quit.
import AppKit

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
	private var server: ServerProcess?
	private var chat: ChatWindowController?

	func applicationDidFinishLaunching(_ notification: Notification) {
		NSApp.mainMenu = MainMenu.build()
		let server = ServerProcess(projectDir: Self.projectDir())
		let chat = ChatWindowController(server: server, configured: Self.isConfigured())
		server.onChange = { [weak chat] state in chat?.show(state) }
		self.server = server
		self.chat = chat
		chat.present()
		server.start()
	}

	func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
		chat?.present()
		return true
	}

	func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
		false
	}

	func applicationWillTerminate(_ notification: Notification) {
		server?.stopAndWait()
	}

	/// 显示 > 重新载入.
	@objc func reloadPage(_ sender: Any?) {
		chat?.reload()
	}

	/// 窗口 > 如心: shows the chat window again after it was closed.
	@objc func showChat(_ sender: Any?) {
		chat?.present()
	}

	/// Whether a connection is saved (src/config.ts), so the window opens at the chat's size instead of setup's.
	private static func isConfigured() -> Bool {
		let environment = ProcessInfo.processInfo.environment
		let home = environment["SERENE_HOME"].map { URL(fileURLWithPath: $0) }
			?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".serene")
		return FileManager.default.fileExists(atPath: home.appendingPathComponent("connection.json").path)
	}

	/// The Serene checkout whose src/server.ts the app runs: SERENE_PROJECT, else the path build.sh recorded.
	private static func projectDir() -> URL {
		if let path = ProcessInfo.processInfo.environment["SERENE_PROJECT"] {
			return URL(fileURLWithPath: path)
		}
		if let path = Bundle.main.object(forInfoDictionaryKey: "SereneProjectDir") as? String {
			return URL(fileURLWithPath: path)
		}
		return URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
	}
}
