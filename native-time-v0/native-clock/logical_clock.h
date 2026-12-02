#ifndef SPEEDYCHROME_NATIVE_TIME_LOGICAL_CLOCK_H_
#define SPEEDYCHROME_NATIVE_TIME_LOGICAL_CLOCK_H_

#include <cstdint>
#include <limits>
#include <optional>

namespace native_time {

// Own the clock on one sequence. Pass nondecreasing microsecond readings from
// an unscaled monotonic clock. Rates are exact multiples of 0.001x.
class LogicalClock {
 public:
  using Tick = std::uint64_t;
  using Rate = std::uint32_t;
  static constexpr Rate kOne = 1000;
  static constexpr Rate kMaximumRate = 16 * kOne;

  explicit LogicalClock(Tick real_us, Tick logical_us = 0)
      : real_anchor_(real_us), logical_anchor_{logical_us, 0} {}

  Tick Now(Tick real_us) const { return Sample(real_us).whole; }

  // Zero pauses logical time. Reanchoring preserves sub-microsecond progress.
  bool SetRate(Tick real_us, Rate rate_milli) {
    if (real_us < real_anchor_ || rate_milli > kMaximumRate) {
      return false;
    }
    logical_anchor_ = Sample(real_us);
    real_anchor_ = real_us;
    rate_ = rate_milli;
    return true;
  }

  Rate rate() const { return rate_; }

  // Returns the earliest real tick that is not before the logical deadline.
  // A paused or out-of-range deadline has no scheduled real wake-up.
  std::optional<Tick> RealDeadline(Tick real_us, Tick logical_deadline_us) const {
    const Tick effective_real = real_us < real_anchor_ ? real_anchor_ : real_us;
    const LogicalInstant now = Sample(effective_real);
    if (logical_deadline_us <= now.whole) {
      return effective_real;
    }
    if (rate_ == 0) {
      return std::nullopt;
    }

    const Tick remaining = logical_deadline_us - now.whole;
    // Divide the large logical interval before multiplying by kOne so the
    // conversion works across the entire Tick range.
    Tick groups = remaining / rate_;
    Tick tail_milli = (remaining % rate_) * kOne;
    if (tail_milli < now.fraction) {
      --groups;
      tail_milli += Tick{rate_} * kOne;
    }
    tail_milli -= now.fraction;
    const Tick tail_real = (tail_milli + rate_ - 1) / rate_;

    const Tick available = kMaxTick - effective_real;
    if (tail_real > available || groups > (available - tail_real) / kOne) {
      return std::nullopt;
    }
    return effective_real + groups * kOne + tail_real;
  }

 private:
  struct LogicalInstant {
    Tick whole;
    Tick fraction;  // Thousandths of a microsecond.
  };

  static constexpr Tick kMaxTick = (std::numeric_limits<Tick>::max)();

  LogicalInstant Sample(Tick real_us) const {
    if (real_us <= real_anchor_ || rate_ == 0) {
      return logical_anchor_;
    }

    const Tick elapsed = real_us - real_anchor_;
    const Tick groups = elapsed / kOne;
    const Tick tail = (elapsed % kOne) * rate_ + logical_anchor_.fraction;
    const Tick tail_whole = tail / kOne;
    const Tick available = kMaxTick - logical_anchor_.whole;
    if (tail_whole > available || groups > (available - tail_whole) / rate_) {
      return {kMaxTick, 0};
    }
    const Tick whole = logical_anchor_.whole + groups * rate_ + tail_whole;
    return {whole, whole == kMaxTick ? 0 : tail % kOne};
  }

  Tick real_anchor_;
  LogicalInstant logical_anchor_;
  Rate rate_ = kOne;
};

}  // namespace native_time

#endif  // SPEEDYCHROME_NATIVE_TIME_LOGICAL_CLOCK_H_
