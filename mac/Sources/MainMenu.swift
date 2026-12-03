// The main menu. The Edit menu matters: without it Cmd-C, Cmd-V, Cmd-A and Cmd-Z do nothing in the webview.
import AppKit

@MainActor
enum MainMenu {
	/// The app's menu bar: 如心, 编辑, 显示 and 窗口.
	static func build() -> NSMenu {
		let main = NSMenu()
		main.addItem(submenu("如心", [
			item("关于如心", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""),
			.separator(),
			item("隐藏如心", #selector(NSApplication.hide(_:)), "h"),
			item("隐藏其他", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
			item("全部显示", #selector(NSApplication.unhideAllApplications(_:)), ""),
			.separator(),
			item("退出如心", #selector(NSApplication.terminate(_:)), "q"),
		]))
		main.addItem(submenu("编辑", [
			item("撤销", Selector(("undo:")), "z"),
			item("重做", Selector(("redo:")), "z", [.command, .shift]),
			.separator(),
			item("剪切", #selector(NSText.cut(_:)), "x"),
			item("拷贝", #selector(NSText.copy(_:)), "c"),
			item("粘贴", #selector(NSText.paste(_:)), "v"),
			item("全选", #selector(NSText.selectAll(_:)), "a"),
		]))
		main.addItem(submenu("显示", [
			item("重新载入", #selector(AppDelegate.reloadPage(_:)), "r"),
		]))
		let window = submenu("窗口", [
			item("最小化", #selector(NSWindow.performMiniaturize(_:)), "m"),
			item("缩放", #selector(NSWindow.performZoom(_:)), ""),
			item("关闭", #selector(NSWindow.performClose(_:)), "w"),
			.separator(),
			item("如心", #selector(AppDelegate.showChat(_:)), "0"),
		])
		main.addItem(window)
		NSApp.windowsMenu = window.submenu
		return main
	}

	private static func submenu(_ title: String, _ items: [NSMenuItem]) -> NSMenuItem {
		let menu = NSMenu(title: title)
		for item in items { menu.addItem(item) }
		let holder = NSMenuItem(title: title, action: nil, keyEquivalent: "")
		holder.submenu = menu
		return holder
	}

	private static func item(
		_ title: String,
		_ action: Selector,
		_ key: String,
		_ modifiers: NSEvent.ModifierFlags = .command
	) -> NSMenuItem {
		let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
		item.keyEquivalentModifierMask = modifiers
		return item
	}
}
