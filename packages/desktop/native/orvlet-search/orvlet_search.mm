// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// First-party Apple Silicon ARM64 NEON SIMD + mmap + Grand Central Dispatch (GCD) native search engine.
// Zero third-party dependencies (macOS 27 Foundation + POSIX + arm_neon.h only).
// Emits ripgrep-compatible --json match/context lines and -c count lines (specs/native-dependency-diet-and-license-reduction.md).

#import <Foundation/Foundation.h>
#include <arm_neon.h>
#include <dispatch/dispatch.h>
#include <dirent.h>
#include <fcntl.h>
#include <fnmatch.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cstring>
#include <iostream>
#include <mutex>
#include <string>
#include <string_view>
#include <vector>

namespace {

struct SearchOptions {
  std::string pattern;
  std::vector<std::string> targets;
  std::vector<std::string> includeGlobs;
  std::vector<std::string> excludeGlobs;
  bool jsonMode = false;
  bool countMode = false;
  bool ignoreCase = false;
  bool multiline = false;
  bool multilineDotall = false;
  bool onlyMatching = false;
  bool hidden = false;
  bool showVersion = false;
  int beforeContext = 0;
  int afterContext = 0;
  size_t maxColumns = 0;
};

struct MappedBuffer {
  int fd = -1;
  const uint8_t* data = nullptr;
  size_t size = 0;
  bool mapped = false;

  bool openFile(const std::string& path) {
    fd = ::open(path.c_str(), O_RDONLY);
    if (fd < 0) return false;
    struct stat st {};
    if (::fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
      ::close(fd);
      fd = -1;
      return false;
    }
    size = static_cast<size_t>(st.st_size);
    if (size == 0) return true;
    void* ptr = ::mmap(nullptr, size, PROT_READ, MAP_PRIVATE, fd, 0);
    if (ptr == MAP_FAILED) {
      ::close(fd);
      fd = -1;
      return false;
    }
    ::madvise(ptr, size, MADV_SEQUENTIAL);
    data = static_cast<const uint8_t*>(ptr);
    mapped = true;
    return true;
  }

  ~MappedBuffer() {
    if (mapped && data != nullptr) ::munmap(const_cast<uint8_t*>(data), size);
    if (fd >= 0) ::close(fd);
  }
};

// ARM64 NEON 16-byte vectorized binary (NUL byte) check across the first 8 KiB.
inline bool looksBinaryNeon(const uint8_t* data, size_t size) {
  const size_t limit = std::min<size_t>(size, 8192);
  size_t i = 0;
  const uint8x16_t zero = vdupq_n_u8(0);
  for (; i + 16 <= limit; i += 16) {
    uint8x16_t chunk = vld1q_u8(data + i);
    uint8x16_t eq = vceqq_u8(chunk, zero);
    if (vmaxvq_u8(eq) != 0) return true;
  }
  for (; i < limit; ++i) {
    if (data[i] == 0) return true;
  }
  return false;
}

// Fast ARM64 NEON literal substring search (vceqq_u8 + vshrn_n_u16 64-bit mask, zero stack spills).
inline size_t neonFindLiteral(const uint8_t* hay, size_t hayLen, const uint8_t* needle, size_t needleLen, size_t start) {
  if (needleLen == 0) return start;
  if (hayLen < needleLen || start > hayLen - needleLen) return std::string::npos;
  const uint8_t first = needle[0];
  const uint8_t last = needle[needleLen - 1];
  const uint8x16_t vFirst = vdupq_n_u8(first);
  const uint8x16_t vLast = vdupq_n_u8(last);
  const size_t maxPos = hayLen - needleLen;
  size_t i = start;

  while (i + 16 <= maxPos + 1) {
    uint8x16_t cFirst = vld1q_u8(hay + i);
    uint8x16_t cLast = vld1q_u8(hay + i + needleLen - 1);
    uint8x16_t eq = vandq_u8(vceqq_u8(cFirst, vFirst), vceqq_u8(cLast, vLast));
    uint8x8_t narrowed = vshrn_n_u16(vreinterpretq_u16_u8(eq), 4);
    uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(narrowed), 0);
    while (mask != 0) {
      unsigned bit = static_cast<unsigned>(__builtin_ctzll(mask));
      size_t candidate = i + (bit >> 2);
      if (needleLen <= 2 || std::memcmp(hay + candidate + 1, needle + 1, needleLen - 2) == 0) {
        return candidate;
      }
      mask &= ~(0xFULL << (bit & ~3U));
    }
    i += 16;
  }
  for (; i <= maxPos; ++i) {
    if (hay[i] == first && hay[i + needleLen - 1] == last &&
        (needleLen <= 2 || std::memcmp(hay + i + 1, needle + 1, needleLen - 2) == 0)) {
      return i;
    }
  }
  return std::string::npos;
}

bool isPureLiteralPattern(const std::string& pat) {
  for (char c : pat) {
    switch (c) {
      case '\\': case '.': case '^': case '$': case '*': case '+':
      case '?': case '(': case ')': case '[': case ']': case '{': case '}': case '|':
        return false;
      default:
        break;
    }
  }
  return !pat.empty();
}

std::string jsonEscape(std::string_view s) {
  std::string out;
  out.reserve(s.size() + 8);
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out.push_back(static_cast<char>(c));
        }
    }
  }
  return out;
}

bool globMatchesPath(const std::string& pattern, const std::string& relPath, const std::string& baseName) {
  std::string norm = pattern;
  if (norm.rfind("**/", 0) == 0) norm = norm.substr(3);
  if (norm.size() >= 3 && norm.compare(norm.size() - 3, 3, "/**") == 0) {
    std::string prefix = norm.substr(0, norm.size() - 3);
    if (relPath == prefix || relPath.rfind(prefix + "/", 0) == 0 || relPath.find("/" + prefix + "/") != std::string::npos) {
      return true;
    }
  }
  // Support simple brace expansion like *.{ts,tsx}
  size_t lb = norm.find('{');
  size_t rb = lb != std::string::npos ? norm.find('}', lb) : std::string::npos;
  if (lb != std::string::npos && rb != std::string::npos) {
    std::string pre = norm.substr(0, lb);
    std::string post = norm.substr(rb + 1);
    std::string body = norm.substr(lb + 1, rb - lb - 1);
    size_t pos = 0;
    while (pos <= body.size()) {
      size_t comma = body.find(',', pos);
      std::string alt = comma == std::string::npos ? body.substr(pos) : body.substr(pos, comma - pos);
      if (globMatchesPath(pre + alt + post, relPath, baseName)) return true;
      if (comma == std::string::npos) break;
      pos = comma + 1;
    }
    return false;
  }
  if (norm.find('/') == std::string::npos) {
    return ::fnmatch(norm.c_str(), baseName.c_str(), 0) == 0;
  }
  return ::fnmatch(norm.c_str(), relPath.c_str(), 0) == 0 || ::fnmatch(pattern.c_str(), relPath.c_str(), 0) == 0;
}

struct GitIgnoreRules {
  std::vector<std::string> patterns;
};

void loadGitIgnore(const std::string& dir, GitIgnoreRules& rules) {
  std::string path = dir + "/.gitignore";
  MappedBuffer buf;
  if (!buf.openFile(path) || buf.size == 0) return;
  std::string_view sv(reinterpret_cast<const char*>(buf.data), buf.size);
  size_t pos = 0;
  while (pos < sv.size()) {
    size_t nl = sv.find('\n', pos);
    std::string_view line = nl == std::string_view::npos ? sv.substr(pos) : sv.substr(pos, nl - pos);
    if (!line.empty() && line.back() == '\r') line.remove_suffix(1);
    while (!line.empty() && (line.front() == ' ' || line.front() == '\t')) line.remove_prefix(1);
    if (!line.empty() && line.front() != '#' && line.front() != '!') {
      rules.patterns.emplace_back(line);
    }
    if (nl == std::string_view::npos) break;
    pos = nl + 1;
  }
}

bool isIgnoredByRules(const GitIgnoreRules& rules, const std::string& relPath, const std::string& name) {
  for (const auto& pat : rules.patterns) {
    std::string clean = pat;
    if (!clean.empty() && clean.back() == '/') clean.pop_back();
    if (!clean.empty() && clean.front() == '/') clean.erase(clean.begin());
    if (globMatchesPath(clean, relPath, name)) return true;
  }
  return false;
}

void collectFiles(
    const std::string& rootDir,
    const std::string& relDir,
    const SearchOptions& opts,
    GitIgnoreRules inheritedRules,
    std::vector<std::string>& outFiles) {
  std::string fullDir = relDir.empty() ? rootDir : (rootDir + "/" + relDir);
  loadGitIgnore(fullDir, inheritedRules);
  DIR* dir = ::opendir(fullDir.c_str());
  if (!dir) return;
  std::vector<std::pair<std::string, bool>> entries;
  while (struct dirent* ent = ::readdir(dir)) {
    std::string name(ent->d_name);
    if (name == "." || name == "..") continue;
    if (!opts.hidden && !name.empty() && name[0] == '.') continue;
    std::string rel = relDir.empty() ? name : (relDir + "/" + name);
    std::string full = fullDir + "/" + name;
    struct stat st {};
    if (::lstat(full.c_str(), &st) != 0) continue;
    if (S_ISLNK(st.st_mode)) continue;
    bool isDir = S_ISDIR(st.st_mode);
    bool excluded = false;
    for (const auto& ex : opts.excludeGlobs) {
      if (globMatchesPath(ex, rel, name)) {
        excluded = true;
        break;
      }
    }
    if (excluded || isIgnoredByRules(inheritedRules, rel, name)) continue;
    if (isDir) {
      entries.emplace_back(rel, true);
    } else if (S_ISREG(st.st_mode)) {
      if (!opts.includeGlobs.empty()) {
        bool matched = false;
        for (const auto& inc : opts.includeGlobs) {
          if (globMatchesPath(inc, rel, name)) {
            matched = true;
            break;
          }
        }
        if (!matched) continue;
      }
      entries.emplace_back(rel, false);
    }
  }
  ::closedir(dir);
  std::sort(entries.begin(), entries.end());
  for (const auto& [rel, isDir] : entries) {
    if (isDir) {
      collectFiles(rootDir, rel, opts, inheritedRules, outFiles);
    } else {
      outFiles.push_back(rel);
    }
  }
}

struct FileSearchOutput {
  std::string output;
  size_t matchCount = 0;
};

struct LineSpan {
  size_t start;
  size_t end;      // excludes \n
  size_t endWithNl;
};

std::vector<LineSpan> splitLines(const uint8_t* data, size_t size) {
  std::vector<LineSpan> lines;
  size_t pos = 0;
  while (pos < size) {
    const void* nlPtr = std::memchr(data + pos, '\n', size - pos);
    if (nlPtr == nullptr) {
      lines.push_back({pos, size, size});
      break;
    }
    size_t nl = static_cast<const uint8_t*>(nlPtr) - data;
    lines.push_back({pos, nl, nl + 1});
    pos = nl + 1;
  }
  return lines;
}

FileSearchOutput searchSingleFile(
    const std::string& displayPath,
    const std::string& fullPath,
    const SearchOptions& opts,
    NSRegularExpression* regex,
    bool useNeonLiteral) {
  FileSearchOutput res;
  MappedBuffer buf;
  if (!buf.openFile(fullPath) || buf.size == 0) return res;
  if (looksBinaryNeon(buf.data, buf.size)) return res;

  if (useNeonLiteral) {
    // Ultra-fast NEON SIMD prefilter: skip entire file immediately if pattern never occurs!
    size_t firstHit = neonFindLiteral(
        buf.data,
        buf.size,
        reinterpret_cast<const uint8_t*>(opts.pattern.data()),
        opts.pattern.size(),
        0);
    if (firstHit == std::string::npos) return res;
  }

  auto lines = splitLines(buf.data, buf.size);
  if (lines.empty()) return res;

  if (opts.multiline) {
    @autoreleasepool {
      NSString* text = [[NSString alloc] initWithBytes:buf.data length:buf.size encoding:NSUTF8StringEncoding];
      if (!text) return res;
      NSArray<NSTextCheckingResult*>* matches =
          [regex matchesInString:text options:0 range:NSMakeRange(0, text.length)];
      if (matches.count == 0) return res;
      res.matchCount = matches.count;
      if (opts.countMode) {
        res.output = displayPath + ":" + std::to_string(res.matchCount) + "\n";
        return res;
      }
      for (NSTextCheckingResult* m in matches) {
        NSRange r = m.range;
        NSString* matchedSub = [text substringWithRange:r];
        NSRange lineRange = [text lineRangeForRange:r];
        NSString* fullLines = [text substringWithRange:lineRange];
        NSString* prefix = [text substringToIndex:r.location];
        size_t lineNumber = 1;
        for (NSUInteger idx = 0; idx < prefix.length; ++idx) {
          if ([prefix characterAtIndex:idx] == '\n') lineNumber++;
        }
        std::string subUtf8(matchedSub.UTF8String ? matchedSub.UTF8String : "");
        std::string lineText(fullLines.UTF8String ? fullLines.UTF8String : "");
        if (lineText.empty() || lineText.back() != '\n') lineText.push_back('\n');
        res.output += "{\"type\":\"match\",\"data\":{\"path\":{\"text\":\"" + jsonEscape(displayPath) +
                      "\"},\"lines\":{\"text\":\"" + jsonEscape(lineText) +
                      "\"},\"line_number\":" + std::to_string(lineNumber) +
                      ",\"submatches\":[{\"match\":{\"text\":\"" + jsonEscape(subUtf8) + "\"}}]}}\n";
      }
      return res;
    }
  }

  // Line-by-line search (NEON literal fast path or NSRegularExpression).
  std::vector<bool> matchedLine(lines.size(), false);
  std::vector<std::vector<std::string>> lineSubmatches(lines.size());

  for (size_t li = 0; li < lines.size(); ++li) {
    const auto& span = lines[li];
    const uint8_t* linePtr = buf.data + span.start;
    size_t lineLen = span.end - span.start;
    if (opts.maxColumns > 0 && lineLen > opts.maxColumns) continue;

    if (useNeonLiteral) {
      size_t pos = 0;
      while (pos <= lineLen) {
        size_t hit = neonFindLiteral(
            linePtr, lineLen, reinterpret_cast<const uint8_t*>(opts.pattern.data()), opts.pattern.size(), pos);
        if (hit == std::string::npos) break;
        matchedLine[li] = true;
        lineSubmatches[li].push_back(opts.pattern);
        pos = hit + std::max<size_t>(1, opts.pattern.size());
      }
    } else {
      @autoreleasepool {
        NSString* lineStr = [[NSString alloc] initWithBytes:linePtr length:lineLen encoding:NSUTF8StringEncoding];
        if (!lineStr) continue;
        NSArray<NSTextCheckingResult*>* matches =
            [regex matchesInString:lineStr options:0 range:NSMakeRange(0, lineStr.length)];
        if (matches.count > 0) {
          matchedLine[li] = true;
          for (NSTextCheckingResult* m in matches) {
            NSString* sub = [lineStr substringWithRange:m.range];
            lineSubmatches[li].emplace_back(sub.UTF8String ? sub.UTF8String : "");
          }
        }
      }
    }
    if (matchedLine[li]) res.matchCount += 1;
  }

  if (res.matchCount == 0) return res;
  if (opts.countMode) {
    res.output = displayPath + ":" + std::to_string(res.matchCount) + "\n";
    return res;
  }

  // Emit ripgrep-compatible JSON match and context events.
  std::vector<bool> includeContext(lines.size(), false);
  if (opts.beforeContext > 0 || opts.afterContext > 0) {
    for (size_t li = 0; li < lines.size(); ++li) {
      if (!matchedLine[li]) continue;
      size_t lo = li > static_cast<size_t>(opts.beforeContext) ? li - static_cast<size_t>(opts.beforeContext) : 0;
      size_t hi = std::min(lines.size() - 1, li + static_cast<size_t>(opts.afterContext));
      for (size_t k = lo; k <= hi; ++k) {
        if (!matchedLine[k]) includeContext[k] = true;
      }
    }
  }

  const std::string escapedPath = jsonEscape(displayPath);
  for (size_t li = 0; li < lines.size(); ++li) {
    if (!matchedLine[li] && !includeContext[li]) continue;
    const auto& span = lines[li];
    std::string_view lineView(reinterpret_cast<const char*>(buf.data + span.start), span.endWithNl - span.start);
    if (matchedLine[li]) {
      res.output += "{\"type\":\"match\",\"data\":{\"path\":{\"text\":\"" + escapedPath +
                    "\"},\"lines\":{\"text\":\"" + jsonEscape(lineView) +
                    "\"},\"line_number\":" + std::to_string(li + 1) + ",\"submatches\":[";
      for (size_t si = 0; si < lineSubmatches[li].size(); ++si) {
        if (si > 0) res.output += ",";
        res.output += "{\"match\":{\"text\":\"" + jsonEscape(lineSubmatches[li][si]) + "\"}}";
      }
      res.output += "]}}\n";
    } else {
      res.output += "{\"type\":\"context\",\"data\":{\"path\":{\"text\":\"" + escapedPath +
                    "\"},\"lines\":{\"text\":\"" + jsonEscape(lineView) +
                    "\"},\"line_number\":" + std::to_string(li + 1) + "}}\n";
    }
  }
  return res;
}

}  // namespace

int main(int argc, char** argv) {
  SearchOptions opts;
  bool afterDoubleDash = false;
  for (int i = 1; i < argc; ++i) {
    std::string arg(argv[i]);
    if (!afterDoubleDash) {
      if (arg == "--") {
        afterDoubleDash = true;
        continue;
      }
      if (arg == "--version" || arg == "-V") {
        opts.showVersion = true;
        continue;
      }
      if (arg == "--json") { opts.jsonMode = true; continue; }
      if (arg == "-c" || arg == "--count") { opts.countMode = true; continue; }
      if (arg == "-i" || arg == "--ignore-case") { opts.ignoreCase = true; continue; }
      if (arg == "-U" || arg == "--multiline") { opts.multiline = true; continue; }
      if (arg == "--multiline-dotall") { opts.multilineDotall = true; continue; }
      if (arg == "--only-matching" || arg == "-o") { opts.onlyMatching = true; continue; }
      if (arg == "--hidden") { opts.hidden = true; continue; }
      if (arg == "--no-config" || arg == "--no-heading" || arg == "--with-filename") continue;
      if (arg == "--color" && i + 1 < argc) { ++i; continue; }
      if (arg == "--max-columns" && i + 1 < argc) {
        opts.maxColumns = static_cast<size_t>(std::strtoull(argv[++i], nullptr, 10));
        continue;
      }
      if (arg == "-C" && i + 1 < argc) {
        int c = std::atoi(argv[++i]);
        opts.beforeContext = c;
        opts.afterContext = c;
        continue;
      }
      if (arg == "-B" && i + 1 < argc) { opts.beforeContext = std::atoi(argv[++i]); continue; }
      if (arg == "-A" && i + 1 < argc) { opts.afterContext = std::atoi(argv[++i]); continue; }
      if ((arg == "--glob" || arg == "-g") && i + 1 < argc) {
        std::string g(argv[++i]);
        if (!g.empty() && g[0] == '!') opts.excludeGlobs.push_back(g.substr(1));
        else opts.includeGlobs.push_back(g);
        continue;
      }
      if ((arg == "-e" || arg == "--regexp") && i + 1 < argc) {
        opts.pattern = argv[++i];
        continue;
      }
    }
    if (opts.pattern.empty() && !afterDoubleDash) {
      opts.pattern = arg;
    } else {
      opts.targets.push_back(arg);
    }
  }

  if (opts.showVersion) {
    std::cout << "orvlet-search 1.0.0 (Apple Silicon ARM64 NEON SIMD + GCD + mmap)\n";
    return 0;
  }

  if (opts.pattern.empty()) {
    std::cerr << "error: empty search pattern\n";
    return 2;
  }

  if (opts.targets.empty()) opts.targets.push_back(".");

  const bool useNeonLiteral = !opts.ignoreCase && !opts.multiline && isPureLiteralPattern(opts.pattern);
  NSRegularExpression* regex = nil;
  if (!useNeonLiteral) {
    NSRegularExpressionOptions reOpts = 0;
    if (opts.ignoreCase) reOpts |= NSRegularExpressionCaseInsensitive;
    if (opts.multilineDotall) reOpts |= NSRegularExpressionDotMatchesLineSeparators;
    NSError* err = nil;
    NSString* nsPat = [NSString stringWithUTF8String:opts.pattern.c_str()];
    regex = [NSRegularExpression regularExpressionWithPattern:nsPat options:reOpts error:&err];
    if (!regex) {
      std::cerr << "regex parse error: " << (err.localizedDescription.UTF8String ?: "invalid regex") << "\n";
      return 2;
    }
  }

  // Build flat file list across targets (directories walked recursively; single files directly).
  struct TargetFile {
    std::string displayPath;
    std::string fullPath;
  };
  std::vector<TargetFile> files;
  for (const auto& target : opts.targets) {
    struct stat st {};
    if (::stat(target.c_str(), &st) != 0) {
      std::cerr << target << ": No such file or directory\n";
      return 2;
    }
    if (S_ISREG(st.st_mode)) {
      files.push_back({target, target});
    } else if (S_ISDIR(st.st_mode)) {
      std::vector<std::string> relFiles;
      GitIgnoreRules rootRules;
      collectFiles(target, "", opts, rootRules, relFiles);
      for (const auto& rel : relFiles) {
        std::string display = (target == ".") ? ("./" + rel) : (target + "/" + rel);
        std::string full = target + "/" + rel;
        files.push_back({display, full});
      }
    }
  }

  std::vector<FileSearchOutput> results(files.size());
  FileSearchOutput* resultsPtr = results.data();
  const TargetFile* filesPtr = files.data();
  const SearchOptions* optsPtr = &opts;
  dispatch_queue_t queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
  dispatch_apply(files.size(), queue, ^(size_t idx) {
    resultsPtr[idx] = searchSingleFile(filesPtr[idx].displayPath, filesPtr[idx].fullPath, *optsPtr, regex, useNeonLiteral);
  });

  size_t totalMatches = 0;
  for (const auto& r : results) {
    if (r.matchCount > 0) {
      totalMatches += r.matchCount;
      std::cout << r.output;
    }
  }
  return totalMatches > 0 ? 0 : 1;
}
