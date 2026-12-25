// Read-only AGX power probe for row 2452's real engine run: the capped target and the live filtered
// GPU draw through the public IOKit registry, as the app's user (no root). Prints one JSON object.
#include <IOKit/IOKitLib.h>
#include <CoreFoundation/CoreFoundation.h>
#include <stdio.h>

static long long number(io_registry_entry_t node, CFStringRef key, int *ok) {
  CFTypeRef value = IORegistryEntryCreateCFProperty(node, key, kCFAllocatorDefault, 0);
  long long result = -1;
  if (value) {
    if (CFGetTypeID(value) == CFNumberGetTypeID()) {
      CFNumberGetValue((CFNumberRef)value, kCFNumberLongLongType, &result);
      *ok = 1;
    }
    CFRelease(value);
  }
  return result;
}

int main(void) {
  io_registry_entry_t node = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("AGXAccelerator"));
  if (!node) {
    printf("{\"found\":false}\n");
    return 2;
  }
  int hasLimit = 0, hasDraw = 0;
  long long limit = number(node, CFSTR("MaxGPUAbsolutePower"), &hasLimit);
  long long draw = number(node, CFSTR("FilteredGPUPower"), &hasDraw);
  int hasTarget = 0;
  long long target = number(node, CFSTR("AbsoluteTarget"), &hasTarget);
  printf("{\"found\":true,\"limitMilliwatts\":%lld,\"filteredMilliwatts\":%lld,\"absoluteTargetMilliwatts\":%lld,\"hasLimit\":%s,\"hasDraw\":%s,\"hasTarget\":%s}\n",
    hasLimit ? limit : -1, hasDraw ? draw : -1, hasTarget ? target : -1, hasLimit ? "true" : "false", hasDraw ? "true" : "false",
    hasTarget ? "true" : "false");
  IOObjectRelease(node);
  return (hasLimit || hasDraw) ? 0 : 1;
}
