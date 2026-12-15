#pragma once
#include <atomic>
#include <vector>

#include "LivePitchShifter.h"

// WhammyShifter — a whammy-style pitch pedal for the live guitar.
//
// A second LivePitchShifter (range widened to +/-2 octaves) plus a dry/wet mix and
// a pedal position. Like a real whammy the pedal sweeps between two intervals:
// the heel interval at position 0 and the toe interval at position 1 (the
// classic "+1 octave" mode is heel 0, toe +1200). Harmony / detune modes use a
// non-zero heel or a mix below 1 to blend the dry note back in.
//
// It sits after the note detectors and before the amp chain (SourceChain), so
// scoring judges what is fretted, the tuner reads the real strings and the
// NAM/IR chain hears the shifted signal, like a pedal in front of an amp.
//
// When disabled (and fully faded out) process() leaves the signal bit-exact.
// Engage / disengage and position / mix moves are smoothed; the shifter itself
// glides its ratio (~30 ms) so pedal sweeps sound continuous.
//
// Threading: setters from any thread (atomics); prepare on the device thread
// while audio is stopped; process on the audio thread (no allocation, no locks).
class WhammyShifter
{
public:
    static constexpr float kMaxIntervalCents = 2400.0f;

    WhammyShifter() { shifter.setMaxShiftCents(kMaxIntervalCents); }

    void prepare(double sampleRate, int maxBlockSize);
    void reset();

    struct Params
    {
        bool enabled = false;
        float heelCents = 0.0f;     // interval at pedal position 0
        float toeCents = 1200.0f;   // interval at pedal position 1
        float position = 1.0f;      // 0..1
        float mix = 1.0f;           // 0 = dry only, 1 = wet only
        float windowMs = LivePitchShifter::kDefaultWindowMs;
    };
    void setParams(const Params& p);
    Params getParams() const;

    // The shift requested right now (heel..toe at the current position), cents.
    float getTargetCents() const;
    bool isActive() const { return active.load(std::memory_order_relaxed); }
    float getCurrentRatio() const { return shifter.getCurrentRatio(); }
    float getLatencySamples() const { return shifter.getLatencySamples(); }

    // In-place mono processing.
    void process(float* mono, int numSamples) noexcept;

private:
    LivePitchShifter shifter;
    std::vector<float> dry;

    std::atomic<bool> enabled{false};
    std::atomic<float> heelCents{0.0f};
    std::atomic<float> toeCents{1200.0f};
    std::atomic<float> position{1.0f};
    std::atomic<float> mix{1.0f};
    std::atomic<bool> active{false};

    // Audio-thread state.
    double sr = 48000.0;
    double wetGain = 0.0;     // smoothed wet level (0 when disabled)
    double dryGain = 1.0;     // smoothed dry level
    double gainStep = 0.0;    // per-sample smoothing increment
};
