// Runs Serene's Node server (src/server.ts) as a child process and finds the page URL it prints.
import Foundation

@MainActor
final class ServerProcess {
	enum State: Equatable {
		case starting
		case ready(URL)
		case failed(String)
	}

	/// Called on the main actor after every change of `state`.
	var onChange: ((State) -> Void)?
	private(set) var state: State = .starting {
		didSet { onChange?(state) }
	}

	let projectDir: URL
	let logURL: URL
	private var process: Process?
	/// The server's stdin. The server exits when it closes, which also happens when this app dies.
	private var input: Pipe?
	private var pending = Data()
	private var stopping = false

	private static let readyPrefix = "SERENE_READY "

	init(projectDir: URL) {
		self.projectDir = projectDir
		logURL = FileManager.default.homeDirectoryForCurrentUser.appending(path: "Library/Logs/Serene/server.log")
	}

	/// Starts the server unless it runs.
	func start() {
		guard process == nil else { return }
		stopping = false
		state = .starting
		DispatchQueue.global(qos: .userInitiated).async {
			let environment = LoginEnvironment.capture()
			Task { @MainActor in self.launch(environment) }
		}
	}

	/// Stops the server and waits up to three seconds for it to exit; used when the app quits.
	func stopAndWait() {
		guard let process else { return }
		stopping = true
		try? input?.fileHandleForWriting.close()
		let deadline = Date().addingTimeInterval(3)
		while process.isRunning, Date() < deadline { usleep(50_000) }
		if process.isRunning { process.terminate() }
	}

	private func launch(_ base: [String: String]) {
		let files = FileManager.default
		let entry = projectDir.appending(path: "src/server.ts")
		guard files.fileExists(atPath: entry.path) else {
			return fail("找不到如心的程序：\(entry.path)")
		}
		guard files.fileExists(atPath: projectDir.appending(path: "node_modules").path) else {
			return fail("还没装依赖。在终端里进入 \(projectDir.path)，运行 npm install --ignore-scripts")
		}
		guard let node = base["SERENE_NODE"] ?? LoginEnvironment.which("node", path: base["PATH"]) else {
			return fail("找不到 node。需要先安装 Node.js 22.19 或更新版本。")
		}

		var environment = base
		environment["SERENE_SHELL"] = "1"
		// A free port chosen by the system, so a server started with `npm start` does not collide with this one.
		environment["SERENE_PORT"] = "0"
		let process = Process()
		process.executableURL = URL(fileURLWithPath: node)
		process.arguments = [entry.path, "--no-open"]
		process.currentDirectoryURL = projectDir
		process.environment = environment
		let input = Pipe()
		let output = Pipe()
		let log = openLog()
		process.standardInput = input
		process.standardOutput = output
		process.standardError = log ?? FileHandle.nullDevice
		log?.write(Data("\n--- \(Date()) \(node) \(entry.path)\n".utf8))
		output.fileHandleForReading.readabilityHandler = { handle in
			let data = handle.availableData
			if data.isEmpty {
				handle.readabilityHandler = nil
				return
			}
			log?.write(data)
			Task { @MainActor in self.received(data) }
		}
		process.terminationHandler = { ended in
			let status = ended.terminationStatus
			Task { @MainActor in self.exited(status: status) }
		}
		do {
			try process.run()
		} catch {
			return fail("启动 node 失败：\(error.localizedDescription)")
		}
		self.process = process
		self.input = input
	}

	private func received(_ data: Data) {
		pending.append(data)
		while let newline = pending.firstIndex(of: UInt8(ascii: "\n")) {
			let line = String(decoding: pending[pending.startIndex..<newline], as: UTF8.self)
			pending.removeSubrange(pending.startIndex...newline)
			if line.hasPrefix(Self.readyPrefix), let url = URL(string: String(line.dropFirst(Self.readyPrefix.count))) {
				state = .ready(url)
			}
		}
	}

	private func exited(status: Int32) {
		process = nil
		input = nil
		pending.removeAll()
		if stopping { return }
		fail("如心的服务停了（退出码 \(status)）。详细日志在 \(logURL.path)")
	}

	private func fail(_ message: String) {
		state = .failed(message)
	}

	private func openLog() -> FileHandle? {
		let files = FileManager.default
		try? files.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
		if !files.fileExists(atPath: logURL.path) { files.createFile(atPath: logURL.path, contents: nil) }
		guard let handle = try? FileHandle(forWritingTo: logURL) else { return nil }
		handle.seekToEndOfFile()
		return handle
	}
}
