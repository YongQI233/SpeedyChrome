#include "logical_clock.h"

#include <array>
#include <cstdlib>
#include <iostream>

namespace {

using native_time::LogicalClock;
using Rate = LogicalClock::Rate;
using Tick = LogicalClock::Tick;

void Check(bool condition, const char* failure) {
  if (!condition) {
    std::cerr << failure << '\n';
    std::exit(EXIT_FAILURE);
  }
}

void TestRateChangesAndDeadlines() {
  LogicalClock clock(1000);
  Check(clock.RealDeadline(1000, 1000000) == 1001000, "1x deadline");
  Check(clock.Now(251000) == 250000, "time before first rate change");
  Check(clock.SetRate(251000, 2000), "select 2x");
  Check(clock.Now(251000) == 250000, "1x to 2x continuity");
  Check(clock.RealDeadline(251000, 1000000) == 626000, "2x in-flight deadline");
  Check(clock.Now(376000) == 500000, "time before second rate change");
  Check(clock.SetRate(376000, 500), "select 0.5x");
  Check(clock.Now(376000) == 500000, "2x to 0.5x continuity");
  Check(clock.RealDeadline(376000, 1000000) == 1376000, "0.5x in-flight deadline");
  Check(clock.Now(1375999) == 999999, "deadline must not fire early");
  Check(clock.Now(1376000) == 1000000, "deadline is ready at the mapped tick");
}

void TestFractionalProgressAndPause() {
  LogicalClock fractional(0, 7);
  Check(fractional.SetRate(0, 500), "select first fractional rate");
  Check(fractional.Now(1) == 7, "read floors a fractional tick");
  Check(fractional.SetRate(1, 333), "select second fractional rate");
  Check(fractional.RealDeadline(1, 8) == 3, "preserve fractions across changes");
  Check(fractional.Now(2) == 7 && fractional.Now(3) == 8,
        "fractional deadline rounds upward");

  LogicalClock clock(100);
  Check(clock.SetRate(100, 500), "start half rate");
  Check(clock.SetRate(103, 0), "pause");
  Check(clock.Now(10000) == 1, "paused clock must not advance");
  Check(!clock.RealDeadline(10000, 2), "paused future deadline has no wake-up");
  Check(clock.RealDeadline(10000, 1) == 10000, "paused due deadline wakes immediately");
  Check(clock.SetRate(10000, 500), "resume");
  Check(clock.Now(10000) == 1 && clock.Now(10001) == 2,
        "pause and resume preserve fractional progress");
  Check(!clock.SetRate(9999, 2000), "reject stale rate changes");
  Check(!clock.SetRate(10001, LogicalClock::kMaximumRate + 1), "reject rate overflow");
  Check(clock.rate() == 500, "rejected changes preserve rate");
}

void TestRange() {
  constexpr Tick maximum = (std::numeric_limits<Tick>::max)();
  LogicalClock regular(0);
  Check(regular.Now(maximum) == maximum, "read full tick range");
  Check(regular.RealDeadline(0, maximum) == maximum, "map full tick range");

  LogicalClock high(maximum - 4, maximum - 2);
  Check(high.SetRate(maximum - 4, LogicalClock::kMaximumRate), "select max rate");
  Check(high.RealDeadline(maximum - 4, maximum) == maximum - 3,
        "round deadline near the limit");
  Check(high.Now(maximum) == maximum, "logical time saturates");
  Check(high.SetRate(maximum, 500) && high.Now(maximum) == maximum,
        "rate change preserves saturation");

  LogicalClock slow(maximum - 2);
  Check(slow.SetRate(maximum - 2, 1), "select min nonzero rate");
  Check(!slow.RealDeadline(maximum - 2, 1), "report unreachable real deadline");
  LogicalClock slow_full_range(0);
  Check(slow_full_range.SetRate(0, 1), "select min rate from zero");
  Check(!slow_full_range.RealDeadline(0, maximum), "large inverse conversion cannot overflow");
}

void TestEarliestDeadlines() {
  constexpr std::array<Rate, 10> rates{1, 3, 125, 333, 500, 999, 1000, 1500, 2000, 16000};
  for (const Rate rate : rates) {
    LogicalClock clock(0);
    Check(clock.SetRate(0, rate), "select a test rate");
    for (Tick real_now = 0; real_now <= 63; ++real_now) {
      for (Tick deadline = 0; deadline <= 100; ++deadline) {
        // With small inputs it is safe to compute directly in thousandths.
        const Tick whole_deadline = deadline * LogicalClock::kOne;
        const Tick current = real_now * rate;
        const Tick wait = whole_deadline <= current
                              ? 0
                              : (whole_deadline - current + rate - 1) / rate;
        const auto converted = clock.RealDeadline(real_now, deadline);
        Check(converted == real_now + wait, "inverse agrees with independent arithmetic");
        Check(clock.Now(*converted) >= deadline, "mapped deadline is ready");
        Check(wait == 0 || clock.Now(*converted - 1) < deadline,
              "mapped deadline is earliest");
      }
    }
  }
}

}  // namespace

int main() {
  TestRateChangesAndDeadlines();
  TestFractionalProgressAndPause();
  TestRange();
  TestEarliestDeadlines();
  std::cout << "PASS: rate continuity, in-flight deadlines, pause, overflow, and "
               "64,640 exact inverse mappings\n";
}
