// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Read-only macOS privacy-grant probe. Every call here is a preflight/status query that never shows
// a prompt. Run it as a child of the installed Orvlet app (responsibility disclaimed by the launcher)
// so macOS attributes the queries to Orvlet. Prints one JSON object; no private data is read: the
// Full Disk Access check opens the Messages database read-only and reads only its 16-byte header.
#import <Foundation/Foundation.h>
#import <ApplicationServices/ApplicationServices.h>
#import <AVFoundation/AVFoundation.h>
#import <EventKit/EventKit.h>
#import <IOKit/hidsystem/IOHIDLib.h>
#include <fcntl.h>
#include <unistd.h>

static NSString *avStatus(AVAuthorizationStatus s) {
  switch (s) { case AVAuthorizationStatusAuthorized: return @"granted"; case AVAuthorizationStatusDenied: return @"denied";
    case AVAuthorizationStatusRestricted: return @"restricted"; default: return @"not-determined"; }
}
static NSString *ekStatus(EKAuthorizationStatus s) {
  switch (s) { case EKAuthorizationStatusFullAccess: return @"full-access"; case EKAuthorizationStatusWriteOnly: return @"write-only";
    case EKAuthorizationStatusDenied: return @"denied"; case EKAuthorizationStatusRestricted: return @"restricted"; default: return @"not-determined"; }
}
static NSString *hidStatus(IOHIDAccessType t) {
  switch (t) { case kIOHIDAccessTypeGranted: return @"granted"; case kIOHIDAccessTypeDenied: return @"denied"; default: return @"unknown"; }
}
static NSString *automation(NSString *bundleId) {
  NSAppleEventDescriptor *target = [NSAppleEventDescriptor descriptorWithBundleIdentifier:bundleId];
  OSStatus rc = AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, false);
  switch (rc) { case noErr: return @"granted"; case errAEEventNotPermitted: return @"denied";
    case errAEEventWouldRequireUserConsent: return @"not-determined"; case procNotFound: return @"target-not-running";
    default: return [NSString stringWithFormat:@"status-%d", (int)rc]; }
}
static NSString *fullDisk(void) {
  NSString *path = [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Messages/chat.db"];
  const char *real = getenv("ORVLET_PROBE_REAL_HOME");
  if (real && *real) path = [[NSString stringWithUTF8String:real] stringByAppendingPathComponent:@"Library/Messages/chat.db"];
  int fd = open(path.fileSystemRepresentation, O_RDONLY);
  if (fd < 0) return errno == ENOENT ? @"no-messages-database" : @"denied";
  char header[16]; ssize_t n = read(fd, header, sizeof header); close(fd);
  return (n == 16 && memcmp(header, "SQLite format 3", 15) == 0) ? @"granted" : @"unreadable";
}
int main(void) {
  @autoreleasepool {
    NSDictionary *out = @{
      @"accessibility": AXIsProcessTrusted() ? @"granted" : @"not-granted",
      @"screenRecording": CGPreflightScreenCaptureAccess() ? @"granted" : @"not-granted",
      @"inputMonitoring": hidStatus(IOHIDCheckAccess(kIOHIDRequestTypeListenEvent)),
      @"postEvents": hidStatus(IOHIDCheckAccess(kIOHIDRequestTypePostEvent)),
      @"microphone": avStatus([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio]),
      @"calendars": ekStatus([EKEventStore authorizationStatusForEntityType:EKEntityTypeEvent]),
      @"fullDiskAccess": fullDisk(),
      @"automationMessages": automation(@"com.apple.MobileSMS"),
      @"automationCalendar": automation(@"com.apple.iCal"),
      @"automationSystemEvents": automation(@"com.apple.systemevents"),
    };
    NSData *json = [NSJSONSerialization dataWithJSONObject:out options:NSJSONWritingSortedKeys error:nil];
    fwrite(json.bytes, 1, json.length, stdout); fputc('\n', stdout);
  }
  return 0;
}
