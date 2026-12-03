// System notifications for what 如心 says while her window is not in front: a reply, a question, an approval request,
// a finished task. Silent. A click on one brings the chat window back.
import AppKit
import UserNotifications

@MainActor
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
	/// Called when the user clicks a notification.
	var onOpen: (@MainActor () -> Void)?
	private var asked = false

	override init() {
		super.init()
		UNUserNotificationCenter.current().delegate = self
	}

	/// Shows one notification. macOS asks for permission the first time; once refused, nothing shows.
	func post(title: String, body: String) {
		if asked {
			Self.add(title: title, body: body)
			return
		}
		asked = true
		UNUserNotificationCenter.current().requestAuthorization(options: [.alert]) { granted, _ in
			if granted { Self.add(title: title, body: body) }
		}
	}

	/// No sound: content.sound stays nil.
	private nonisolated static func add(title: String, body: String) {
		let content = UNMutableNotificationContent()
		content.title = title
		content.body = body
		let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
		UNUserNotificationCenter.current().add(request)
	}

	nonisolated func userNotificationCenter(
		_ center: UNUserNotificationCenter,
		didReceive response: UNNotificationResponse,
		withCompletionHandler completionHandler: @escaping () -> Void
	) {
		DispatchQueue.main.async {
			MainActor.assumeIsolated { self.onOpen?() }
		}
		completionHandler()
	}
}
