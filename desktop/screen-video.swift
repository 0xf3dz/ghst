import AppKit
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Darwin
import ImageIO
import ScreenCaptureKit
import Vision

// stdout: UInt32 LE payload length, UInt8 type, then payload.
// 1: UInt32 LE display ID. 2: UInt32 LE width/height/text length, UTF-8 text, JPEG.
// Text length UInt32.max means OCR is unavailable; zero means no text was found.
// 3: UTF-8 error (at most 4096 bytes). stdin: one byte per acknowledged frame.
// Only one frame can be outstanding; no frames are written to disk.
private let maximumJPEGBytes = 6 * 1024 * 1024
private let maximumTextBytes = 64 * 1024
private let outputLock = NSLock()
private func appendUInt32(_ value: UInt32, to data: inout Data) {
    var little = value.littleEndian
    withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
}
private func packet(_ type: UInt8, _ payload: Data) {
    outputLock.lock()
    defer { outputLock.unlock() }
    var data = Data()
    appendUInt32(UInt32(payload.count + 1), to: &data)
    data.append(type)
    data.append(payload)
    FileHandle.standardOutput.write(data)
}
private func failure(_ message: String) {
    packet(3, Data(message.utf8.prefix(4096)))
}
private enum CaptureError: LocalizedError {
    case message(String)
    var errorDescription: String? {
        switch self { case .message(let message): return message }
    }
}

@available(macOS 13.0, *)
private final class DisplayCapture: NSObject, SCStreamOutput, SCStreamDelegate {
    private let displayID: CGDirectDisplayID
    private let videoQueue = DispatchQueue(label: "local.ghst.screen-video")
    private let stateLock = NSLock()
    private let context = CIContext(options: [.cacheIntermediates: false])
    private let colorSpace = CGColorSpaceCreateDeviceRGB()
    private var stream: SCStream?
    private var monitorTask: Task<Void, Never>?
    private var stopping = false
    private var acceptingFrames = false
    private var frameOutstanding = false
    private var lastFrameTime: TimeInterval = 0

    init(displayID: CGDirectDisplayID) {
        self.displayID = displayID
        super.init()
    }

    private func setAcceptingFrames(_ value: Bool) {
        stateLock.lock()
        acceptingFrames = value
        stateLock.unlock()
    }

    func acknowledge() {
        stateLock.lock()
        frameOutstanding = false
        stateLock.unlock()
    }

    private func reserveFrame() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        let now = ProcessInfo.processInfo.systemUptime
        guard acceptingFrames, !frameOutstanding, now - lastFrameTime >= 0.9 else { return false }
        frameOutstanding = true
        lastFrameTime = now
        return true
    }

    @MainActor func start() async {
        do {
            guard CGDisplayIsActive(displayID) != 0 else {
                throw CaptureError.message("The saved capture display is disconnected. Select connected displays in Screen coding settings.")
            }
            let content: SCShareableContent
            do {
                content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            } catch {
                throw CaptureError.message("Screen recording permission is unavailable: \(error.localizedDescription). Enable the application in System Settings > Privacy & Security > Screen & System Audio Recording, then restart it. For a source launch, check the terminal or IDE permission too.")
            }
            guard !stopping else { return }
            guard let display = content.displays.first(where: { $0.displayID == displayID }) else {
                throw CaptureError.message("The saved capture display is not available to ScreenCaptureKit. No other display was selected.")
            }
            let sourceWidth = max(1, CGDisplayPixelsWide(displayID))
            let sourceHeight = max(1, CGDisplayPixelsHigh(displayID))
            let scale = min(1.0, min(3840.0 / Double(sourceWidth), 2160.0 / Double(sourceHeight)))
            let configuration = SCStreamConfiguration()
            configuration.width = max(1, Int(Double(sourceWidth) * scale))
            configuration.height = max(1, Int(Double(sourceHeight) * scale))
            configuration.pixelFormat = kCVPixelFormatType_32BGRA
            configuration.minimumFrameInterval = CMTime(value: 1, timescale: 1)
            configuration.queueDepth = 3
            configuration.showsCursor = false
            configuration.capturesAudio = false
            let filter = SCContentFilter(display: display, excludingWindows: [])
            let capture = SCStream(filter: filter, configuration: configuration, delegate: self)
            stream = capture
            try capture.addStreamOutput(self, type: .screen, sampleHandlerQueue: videoQueue)
            var ready = Data()
            appendUInt32(displayID, to: &ready)
            packet(1, ready)
            setAcceptingFrames(true)
            try await capture.startCapture()
            guard !stopping else { return }
            monitorTask = Task { @MainActor in
                while !Task.isCancelled {
                    do { try await Task.sleep(nanoseconds: 1_000_000_000) }
                    catch { return }
                    guard !Task.isCancelled, !self.stopping else { return }
                    if CGDisplayIsActive(self.displayID) == 0 {
                        await self.stop(error: "The capture display disconnected. Capture stopped; no other display was selected.")
                        return
                    }
                }
            }
        } catch {
            await stop(error: "Screen video could not start: \(error.localizedDescription)")
        }
    }

    @MainActor func stop(error: String? = nil) async {
        guard !stopping else { return }
        stopping = true
        setAcceptingFrames(false)
        monitorTask?.cancel()
        if let error { failure(error) }
        if let stream { try? await stream.stopCapture() }
        exit(error == nil ? 0 : 1)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        Task { @MainActor in await self.stop(error: "Screen video ended: \(error.localizedDescription)") }
    }

    private func recognizedText(_ pixelBuffer: CVPixelBuffer) -> Data? {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .fast
        request.recognitionLanguages = ["en-US"]
        request.usesLanguageCorrection = false
        let handler = VNImageRequestHandler(cvPixelBuffer: pixelBuffer, orientation: .up, options: [:])
        do {
            try handler.perform([request])
            var text = Data()
            for observation in request.results ?? [] {
                guard let candidate = observation.topCandidates(1).first else { continue }
                let line = Data(candidate.string.utf8)
                let separatorBytes = text.isEmpty ? 0 : 1
                // An incomplete prefix cannot reliably identify a changed task.
                guard text.count + separatorBytes + line.count <= maximumTextBytes else { return nil }
                if separatorBytes != 0 { text.append(10) }
                text.append(line)
            }
            return text
        } catch {
            // OCR is supplemental; the same captured image remains available.
            return nil
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid, CMSampleBufferDataIsReady(sampleBuffer),
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let rawStatus = attachments.first?[.status] as? Int,
              SCFrameStatus(rawValue: rawStatus) == .complete,
              let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer), reserveFrame() else { return }
        autoreleasepool {
            let image = CIImage(cvPixelBuffer: pixelBuffer)
            guard let cgImage = context.createCGImage(image, from: image.extent, format: .RGBA8, colorSpace: colorSpace) else {
                Task { @MainActor in await self.stop(error: "Could not encode the captured display image.") }
                return
            }
            var jpeg: Data?
            for quality in [0.82, 0.6, 0.4] {
                let encoded = NSMutableData()
                guard let destination = CGImageDestinationCreateWithData(encoded as CFMutableData, "public.jpeg" as CFString, 1, nil) else { break }
                CGImageDestinationAddImage(destination, cgImage, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
                if CGImageDestinationFinalize(destination), encoded.length <= maximumJPEGBytes {
                    jpeg = encoded as Data
                    break
                }
            }
            guard let jpeg, !jpeg.isEmpty else {
                Task { @MainActor in await self.stop(error: "The display image exceeds the supported frame size.") }
                return
            }
            var payload = Data()
            appendUInt32(UInt32(cgImage.width), to: &payload)
            appendUInt32(UInt32(cgImage.height), to: &payload)
            let text = recognizedText(pixelBuffer)
            appendUInt32(text.map { UInt32($0.count) } ?? UInt32.max, to: &payload)
            if let text { payload.append(text) }
            payload.append(jpeg)
            packet(2, payload)
        }
    }
}

signal(SIGPIPE, SIG_IGN)
if #available(macOS 13.0, *) {
    guard CommandLine.arguments.count == 2,
          let displayID = UInt32(CommandLine.arguments[1]), displayID != 0 else {
        failure("A valid saved capture display ID is required.")
        exit(1)
    }
    let capture = DisplayCapture(displayID: displayID)
    FileHandle.standardInput.readabilityHandler = { input in
        let data = input.availableData
        if data.isEmpty {
            input.readabilityHandler = nil
            Task { @MainActor in await capture.stop() }
        } else if data.count == 1, data.first == 1 {
            capture.acknowledge()
        } else {
            input.readabilityHandler = nil
            Task { @MainActor in await capture.stop(error: "Invalid screen video acknowledgement.") }
        }
    }
    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    let terminate = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    let interrupt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
    terminate.setEventHandler { Task { @MainActor in await capture.stop() } }
    interrupt.setEventHandler { Task { @MainActor in await capture.stop() } }
    terminate.resume()
    interrupt.resume()
    Task { @MainActor in await capture.start() }
    withExtendedLifetime((capture, terminate, interrupt)) { dispatchMain() }
} else {
    failure("Native screen video requires macOS 13 or later.")
    exit(1)
}
