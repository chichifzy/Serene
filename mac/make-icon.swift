// Draws the app icon: logo.png clipped to Apple's rounded plate, as an .iconset directory for iconutil.
// Usage: make-icon <logo.png> <out.iconset>
import AppKit

let logo = NSImage(contentsOfFile: CommandLine.arguments[1])!

func png(pixels: Int) -> Data {
	let rep = NSBitmapImageRep(
		bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
		hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
	NSGraphicsContext.saveGraphicsState()
	NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
	NSGraphicsContext.current?.imageInterpolation = .high
	let s = CGFloat(pixels) / 1024
	// Apple's grid: an 824 plate centred on the 1024 canvas, with room for its shadow.
	let plate = NSRect(x: 100 * s, y: 100 * s, width: 824 * s, height: 824 * s)
	let path = NSBezierPath(roundedRect: plate, xRadius: 185 * s, yRadius: 185 * s)
	let shadow = NSShadow()
	shadow.shadowColor = NSColor.black.withAlphaComponent(0.25)
	shadow.shadowBlurRadius = 20 * s
	shadow.shadowOffset = NSSize(width: 0, height: -10 * s)
	NSGraphicsContext.saveGraphicsState()
	shadow.set()
	NSColor.white.setFill()
	path.fill()
	NSGraphicsContext.restoreGraphicsState()

	NSGraphicsContext.saveGraphicsState()
	path.addClip()
	logo.draw(in: plate, from: .zero, operation: .sourceOver, fraction: 1)
	NSGraphicsContext.restoreGraphicsState()
	NSGraphicsContext.restoreGraphicsState()
	return rep.representation(using: .png, properties: [:])!
}

let out = URL(fileURLWithPath: CommandLine.arguments[2])
try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
for size in [16, 32, 128, 256, 512] {
	try png(pixels: size).write(to: out.appending(path: "icon_\(size)x\(size).png"))
	try png(pixels: size * 2).write(to: out.appending(path: "icon_\(size)x\(size)@2x.png"))
}
