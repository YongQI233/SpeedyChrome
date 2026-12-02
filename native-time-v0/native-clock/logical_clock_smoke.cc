#include "logical_clock.h"

#include <array>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <iostream>
#include <mutex>
#include <thread>

namespace {

using native_time::LogicalClock;
using Tick = LogicalClock::Tick;
using Rate = LogicalClock::Rate;
using SteadyClock = std::chrono::steady_clock;
using Micros = std::chrono::microseconds;

constexpr Tick kLogicalDeadline = 400'000;
constexpr Tick kRateChange = 120'000;
constexpr Tick kMaximumWakeupLateness = 150'000;

struct Measurement {
  const char* name;
  Tick expected;
  Tick elapsed;
  Tick rate_changed_at;
  Tick deadline_before_change;
  Tick deadline_after_change;
  bool passed;
};

Measurement RunCase(const char* name, Rate initial_rate, bool change_during_wait) {
  const auto start = SteadyClock::now();
  const auto read_time = [&] {
    return static_cast<Tick>(std::chrono::duration_cast<Micros>(
                                 SteadyClock::now() - start).count());
  };

  LogicalClock clock(0);
  if (!clock.SetRate(0, initial_rate)) {
    std::abort();
  }
  std::condition_variable wake;
  std::mutex mutex;
  bool change_pending = false;
  std::thread change_request;
  if (change_during_wait) {
    change_request = std::thread([&] {
      std::this_thread::sleep_until(start + Micros(kRateChange));
      {
        const std::lock_guard lock(mutex);
        change_pending = true;
      }
      wake.notify_one();
    });
  }

  Tick now = read_time();
  Measurement result{name, 0, 0, 0, 0, 0, false};
  bool uninterrupted = true;
  while (clock.Now(now) < kLogicalDeadline) {
    const Tick deadline = clock.RealDeadline(now, kLogicalDeadline).value();
    std::unique_lock lock(mutex);
    const bool change_requested =
        wake.wait_until(lock, start + Micros(deadline), [&] { return change_pending; });
    now = read_time();
    if (change_requested && clock.Now(now) < kLogicalDeadline) {
      change_pending = false;
      result.rate_changed_at = now;
      result.deadline_before_change = deadline;
      const Tick logical_before = clock.Now(now);
      uninterrupted = clock.SetRate(now, 2000) && clock.Now(now) == logical_before;
      result.deadline_after_change = clock.RealDeadline(now, kLogicalDeadline).value();
    }
  }
  if (change_request.joinable()) {
    change_request.join();
  }
  result.elapsed = now;
  if (change_during_wait) {
    result.expected = result.rate_changed_at +
                      (kLogicalDeadline - result.rate_changed_at + 1) / 2;
    uninterrupted = uninterrupted && result.rate_changed_at >= kRateChange &&
                    result.deadline_before_change == kLogicalDeadline &&
                    result.deadline_after_change == result.expected &&
                    result.deadline_after_change < result.deadline_before_change;
  } else {
    result.expected = (kLogicalDeadline * LogicalClock::kOne + initial_rate - 1) /
                      initial_rate;
  }
  result.passed = uninterrupted && result.elapsed >= result.expected &&
                  result.elapsed - result.expected <= kMaximumWakeupLateness;
  return result;
}

void PrintMeasurement(const Measurement& result) {
  std::cout << "{\"case\":\"" << result.name << "\",\"expectedUs\":" << result.expected
            << ",\"elapsedUs\":" << result.elapsed;
  if (result.rate_changed_at != 0) {
    std::cout << ",\"rateChangedAtUs\":" << result.rate_changed_at
              << ",\"oldWakeupUs\":" << result.deadline_before_change
              << ",\"rearmedWakeupUs\":" << result.deadline_after_change;
  }
  std::cout << ",\"passed\":" << (result.passed ? "true" : "false") << '}';
}

}  // namespace

int main() {
  const std::array cases = {RunCase("1x", 1000, false),
                            RunCase("2x", 2000, false),
                            RunCase("0.5x", 500, false),
                            RunCase("1x-to-2x-in-flight", 1000, true)};
  std::cout << "{\"logicalDeadlineUs\":" << kLogicalDeadline
            << ",\"maximumWakeupLatenessUs\":" << kMaximumWakeupLateness
            << ",\"cases\":[";
  bool passed = true;
  for (std::size_t index = 0; index < cases.size(); ++index) {
    if (index != 0) {
      std::cout << ',';
    }
    PrintMeasurement(cases[index]);
    passed = passed && cases[index].passed;
  }
  std::cout << "]}\n";
  return passed ? EXIT_SUCCESS : EXIT_FAILURE;
}
