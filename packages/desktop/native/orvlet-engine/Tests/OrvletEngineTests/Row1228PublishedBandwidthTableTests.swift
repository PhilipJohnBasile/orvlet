// Published Apple chip peak mappings shared by rows 1110 and 1228.
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct Row1228PublishedBandwidthTableTests {
  init() { MetalLibraryAnchor.register }

  @Test func publishedPeaksRetainModelConfigurationRanges() {
    #expect(EngineBandwidthEstimate.peak(for: "Apple M5 Pro") == .init(low: 307, high: 307))
    #expect(EngineBandwidthEstimate.peak(for: "Apple M5 Max") == .init(low: 460, high: 614))
    #expect(EngineBandwidthEstimate.peak(for: "Apple M5 Ultra") == .init(low: 1_200, high: 1_200))
    #expect(EngineBandwidthEstimate.peak(for: "Apple M6") == .init(low: 153, high: 170))
  }

  @Test func unlistedConfigurationsRemainUnknown() {
    #expect(EngineBandwidthEstimate.peak(for: "Apple M6 Pro") == nil)
    #expect(EngineBandwidthEstimate.peak(for: "Apple M6 Max") == nil)
  }
}
