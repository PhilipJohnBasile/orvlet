// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <UserNotifications/UserNotifications.h>
#import "OrvletMacNotifications-Swift.h"
#include <node_api.h>
#include <mutex>

static napi_threadsafe_function listener;
static std::mutex listenerLock;

static void CallJS(napi_env env, napi_value callback, void *, void *data) {
    NSDictionary *event = CFBridgingRelease(data);
    if (!env || !callback) return;
    napi_value args[3], receiver;
    NSArray *values = @[event[@"id"], event[@"action"], event[@"text"]];
    for (NSUInteger index = 0; index < values.count; ++index) {
        napi_create_string_utf8(env, [values[index] UTF8String], NAPI_AUTO_LENGTH, &args[index]);
    }
    napi_get_undefined(env, &receiver);
    napi_call_function(env, receiver, callback, 3, args, nullptr);
}

static void Emit(NSString *identifier, NSString *action, NSString *text = @"") {
    std::lock_guard<std::mutex> lock(listenerLock);
    if (!listener) return;
    CFTypeRef event = CFBridgingRetain(@{@"id": identifier, @"action": action, @"text": text});
    if (napi_call_threadsafe_function(listener, const_cast<void *>(event), napi_tsfn_nonblocking) != napi_ok) {
        CFRelease(event);
    }
}

static bool SignedApplicationBundle() {
    NSBundle *bundle = NSBundle.mainBundle;
    if (![bundle.bundleURL.pathExtension isEqualToString:@"app"] || !bundle.bundleIdentifier.length) return false;
    SecCodeRef code = nullptr;
    if (SecCodeCopySelf(kSecCSDefaultFlags, &code) != errSecSuccess) return false;
    SecStaticCodeRef staticCode = nullptr;
    OSStatus status = SecCodeCopyStaticCode(code, kSecCSDefaultFlags, &staticCode);
    CFRelease(code);
    if (status != errSecSuccess) return false;
    CFDictionaryRef info = nullptr;
    status = SecCodeCopySigningInformation(staticCode, kSecCSSigningInformation, &info);
    CFRelease(staticCode);
    NSDictionary *signature = CFBridgingRelease(info);
    return status == errSecSuccess && [signature[(__bridge NSString *)kSecCodeInfoTeamIdentifier] length] > 0;
}

static napi_value JsBoolean(napi_env env, bool result) {
    napi_value value;
    napi_get_boolean(env, result, &value);
    return value;
}

static void Cleanup(void *) {
    [OrvletTaskNotificationBridge stop];
    std::lock_guard<std::mutex> lock(listenerLock);
    if (listener) napi_release_threadsafe_function(listener, napi_tsfn_abort);
    listener = nullptr;
}

static napi_value Initialize(napi_env env, napi_callback_info info) {
    if (listener || !SignedApplicationBundle()) return JsBoolean(env, false);
    size_t count = 1;
    napi_value callback, name;
    napi_valuetype type;
    if (napi_get_cb_info(env, info, &count, &callback, nullptr, nullptr) != napi_ok || count != 1 ||
        napi_typeof(env, callback, &type) != napi_ok || type != napi_function) return JsBoolean(env, false);
    napi_create_string_utf8(env, "Orvlet task notifications", NAPI_AUTO_LENGTH, &name);
    if (napi_create_threadsafe_function(env, callback, nullptr, name, 0, 1, nullptr, nullptr, nullptr,
                                        CallJS, &listener) != napi_ok) return JsBoolean(env, false);
    if (![OrvletTaskNotificationBridge start:^(NSString *identifier, NSString *action, NSString *text) { Emit(identifier, action, text); }]) {
        napi_release_threadsafe_function(listener, napi_tsfn_abort);
        listener = nullptr;
        return JsBoolean(env, false);
    }
    napi_unref_threadsafe_function(env, listener);
    napi_add_env_cleanup_hook(env, Cleanup, nullptr);
    return JsBoolean(env, true);
}

static NSString *StringProperty(napi_env env, napi_value object, const char *name, size_t limit) {
    napi_value property;
    size_t length;
    if (napi_get_named_property(env, object, name, &property) != napi_ok ||
        napi_get_value_string_utf8(env, property, nullptr, 0, &length) != napi_ok || length > limit) return @"";
    NSMutableData *buffer = [NSMutableData dataWithLength:length + 1];
    if (napi_get_value_string_utf8(env, property, static_cast<char *>(buffer.mutableBytes), length + 1, &length) != napi_ok) return @"";
    return [[NSString alloc] initWithBytes:buffer.bytes length:length encoding:NSUTF8StringEncoding] ?: @"";
}

static napi_value Prepare(napi_env env, napi_callback_info info) {
    return JsBoolean(env, [OrvletTaskNotificationBridge prepare]);
}

static napi_value Show(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value payload;
    if (napi_get_cb_info(env, info, &count, &payload, nullptr, nullptr) != napi_ok || count != 1) {
        return JsBoolean(env, false);
    }
    return JsBoolean(env, [OrvletTaskNotificationBridge show:@{
        @"id": StringProperty(env, payload, "id", 80),
        @"title": StringProperty(env, payload, "title", 16384),
        @"body": StringProperty(env, payload, "body", 32768),
        @"thread": StringProperty(env, payload, "thread", 80),
        @"layout": StringProperty(env, payload, "layout", 16),
        @"interruption": StringProperty(env, payload, "interruption", 16),
        @"thumbnail": StringProperty(env, payload, "thumbnail", 262170),
    }]);
}

static napi_value Init(napi_env env, napi_value exports) {
    napi_property_descriptor methods[] = {
        {"initialize", nullptr, Initialize, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"prepare", nullptr, Prepare, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"show", nullptr, Show, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
    return exports;
}

NAPI_MODULE(orvlet_mac_notifications, Init)
