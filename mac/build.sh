#!/bin/sh
# Builds mac/build/如心.app: compiles the Swift sources, draws the icon and records where this checkout lives, since
# the app runs src/server.ts from it. With --install it also copies the app to ~/Applications.
set -eu
cd "$(dirname "$0")"
project="$(cd .. && pwd)"
mkdir -p build

swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos14.0" -o build/Serene Sources/*.swift

if [ ! -f build/AppIcon.icns ] || [ make-icon.swift -nt build/AppIcon.icns ] || [ logo.png -nt build/AppIcon.icns ]; then
	rm -rf build/AppIcon.iconset
	swiftc -O -o build/make-icon make-icon.swift
	build/make-icon logo.png build/AppIcon.iconset
	iconutil -c icns build/AppIcon.iconset -o build/AppIcon.icns
fi

app="build/如心.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp build/Serene "$app/Contents/MacOS/Serene"
cp Info.plist "$app/Contents/Info.plist"
plutil -insert SereneProjectDir -string "$project" "$app/Contents/Info.plist"
cp build/AppIcon.icns "$app/Contents/Resources/AppIcon.icns"
cp ../public/avatar.png "$app/Contents/Resources/avatar.png"
codesign --force --sign - "$app"

if [ "${1:-}" = "--install" ]; then
	mkdir -p "$HOME/Applications"
	rm -rf "$HOME/Applications/如心.app"
	ditto "$app" "$HOME/Applications/如心.app"
	echo "$HOME/Applications/如心.app"
else
	echo "$(pwd)/$app"
fi
