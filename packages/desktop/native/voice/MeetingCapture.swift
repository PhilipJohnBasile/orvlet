// Live meeting audio. The Host owns saved notes; this helper keeps only bounded PCM buffers.
import Foundation
import AVFoundation
import ScreenCaptureKit
import CoreMedia

final class MeetingCapture: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let id: String
    private let microphone: AudioSource
    private let lock = NSLock()
    private var pcm: [String: Data] = [:]
    private var offsets: [String: Double] = [:]
    private var running = false
    private var warning = ""
    private var stream: SCStream?
    private var deadline: Task<Void, Never>?
    private let started = Date()
    private let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!
    private let queue = DispatchQueue(label: "orvlet.meeting.audio")

    init(id: String, microphone: AudioSource) { self.id = id; self.microphone = microphone }

    func begin(systemAudio: Bool) async throws {
        lock.withLock { running = true }
        do {
            if systemAudio {
                guard CGPreflightScreenCaptureAccess() else {
                    throw VoiceHelperError(code: "screen_recording_missing", message: "Allow Screen Recording for Orvlet in System Settings, then reopen Orvlet and start again.")
                }
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                guard let display = content.displays.first else {
                    throw VoiceHelperError(code: "display_missing", message: "No display is available for Mac audio capture.")
                }
                let configuration = SCStreamConfiguration()
                configuration.capturesAudio = true
                configuration.excludesCurrentProcessAudio = true
                configuration.sampleRate = 16_000
                configuration.channelCount = 1
                configuration.width = 2
                configuration.height = 2
                configuration.minimumFrameInterval = CMTime(value: 1, timescale: 1)
                let ownApps = content.applications.filter { $0.bundleIdentifier == "dev.orvlet.app" || $0.bundleIdentifier.hasPrefix("dev.orvlet.app.") }
                let filter = SCContentFilter(display: display, excludingApplications: ownApps, exceptingWindows: [])
                let capture = SCStream(filter: filter, configuration: configuration, delegate: self)
                try capture.addStreamOutput(self, type: .audio, sampleHandlerQueue: queue)
                stream = capture
                try await capture.startCapture()
            }
            microphone.onLost = { [weak self] _ in
                Task { await self?.stop(reason: "The microphone disconnected. The transcript may be incomplete.") }
            }
            try microphone.start(format: format) { [weak self] buffer in self?.append(buffer, source: "microphone") }
            deadline = Task { [weak self] in
                do { try await Task.sleep(nanoseconds: 4 * 60 * 60 * 1_000_000_000) } catch { return }
                await self?.stop(reason: "Recording stopped at the four-hour limit.")
            }
        } catch {
            await stop(reason: "Recording could not start.")
            throw error
        }
    }

    private func append(_ buffer: AVAudioPCMBuffer, source: String) {
        guard let samples = buffer.floatChannelData?[0] else { return }
        let bytes = pcm16(fromFloats: UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength)))
        let overflow = lock.withLock { () -> Bool in
            guard running else { return false }
            guard (pcm[source]?.count ?? 0) + bytes.count <= 16_000 * 2 * 120 else { return true }
            if pcm[source]?.isEmpty != false { offsets[source] = Date().timeIntervalSince(started) }
            pcm[source, default: Data()].append(bytes)
            return false
        }
        if overflow { Task { await self.stop(reason: "Transcription could not keep up. Recording stopped; the final transcript may be incomplete.") } }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sampleBuffer.isValid, let description = sampleBuffer.formatDescription else { return }
        let inputFormat = AVAudioFormat(cmAudioFormatDescription: description)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: AVAudioFrameCount(sampleBuffer.numSamples)) else { return }
        buffer.frameLength = buffer.frameCapacity
        let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(sampleBuffer, at: 0, frameCount: Int32(buffer.frameLength), into: buffer.mutableAudioBufferList)
        guard status == noErr, let converted = BufferConverter(from: inputFormat, to: format).convert(buffer) else {
            Task { await self.stop(reason: "Mac audio could not be read. The transcript may be incomplete.") }
            return
        }
        append(converted, source: "system")
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        Task { await self.stop(reason: "Mac audio capture stopped. The transcript may be incomplete.") }
    }

    func stop(reason: String = "") async {
        let shouldStop = lock.withLock { () -> Bool in
            guard running else { return false }
            running = false
            warning = reason
            return true
        }
        guard shouldStop else { return }
        deadline?.cancel()
        microphone.stop()
        if let stream { try? await stream.stopCapture() }
        stream = nil
    }

    func read() -> [String: Any] {
        lock.withLock {
            let chunks: [[String: Any]] = ["microphone", "system"].compactMap { source in
                guard let bytes = pcm[source], !bytes.isEmpty else { return nil }
                return ["source": source, "offsetSeconds": offsets[source] ?? 0, "audio": wavFile(pcm16: bytes).base64EncodedString()]
            }
            pcm.removeAll(keepingCapacity: true)
            offsets.removeAll(keepingCapacity: true)
            return ["active": running, "warning": warning, "chunks": chunks]
        }
    }
}
