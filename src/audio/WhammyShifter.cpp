#include "WhammyShifter.h"

#include <algorithm>
#include <cmath>

namespace
{
constexpr double kGainFadeSeconds = 0.02;

float finiteOr(float v, float fallback) { return std::isfinite(v) ? v : fallback; }
} // namespace

void WhammyShifter::prepare(double sampleRate, int maxBlockSize)
{
    sr = sampleRate > 0.0 ? sampleRate : 48000.0;
    gainStep = 1.0 / (kGainFadeSeconds * sr);
    shifter.prepare(sr, maxBlockSize);
    dry.assign((size_t) std::max(maxBlockSize, 1), 0.0f);
    reset();
}

void WhammyShifter::reset()
{
    shifter.reset();
    wetGain = 0.0;
    dryGain = 1.0;
    active.store(false, std::memory_order_relaxed);
}

void WhammyShifter::setParams(const Params& p)
{
    const float lim = kMaxIntervalCents;
    heelCents.store(std::clamp(finiteOr(p.heelCents, 0.0f), -lim, lim), std::memory_order_relaxed);
    toeCents.store(std::clamp(finiteOr(p.toeCents, 0.0f), -lim, lim), std::memory_order_relaxed);
    position.store(std::clamp(finiteOr(p.position, 1.0f), 0.0f, 1.0f), std::memory_order_relaxed);
    mix.store(std::clamp(finiteOr(p.mix, 1.0f), 0.0f, 1.0f), std::memory_order_relaxed);
    shifter.setWindowMs(finiteOr(p.windowMs, LivePitchShifter::kDefaultWindowMs));
    enabled.store(p.enabled, std::memory_order_relaxed);
}

WhammyShifter::Params WhammyShifter::getParams() const
{
    Params p;
    p.enabled = enabled.load(std::memory_order_relaxed);
    p.heelCents = heelCents.load(std::memory_order_relaxed);
    p.toeCents = toeCents.load(std::memory_order_relaxed);
    p.position = position.load(std::memory_order_relaxed);
    p.mix = mix.load(std::memory_order_relaxed);
    p.windowMs = shifter.getWindowMs();
    return p;
}

float WhammyShifter::getTargetCents() const
{
    if (! enabled.load(std::memory_order_relaxed)) return 0.0f;
    const float h = heelCents.load(std::memory_order_relaxed);
    const float t = toeCents.load(std::memory_order_relaxed);
    return h + (t - h) * position.load(std::memory_order_relaxed);
}

void WhammyShifter::process(float* mono, int numSamples) noexcept
{
    if (mono == nullptr || numSamples <= 0 || dry.empty())
        return;

    const bool on = enabled.load(std::memory_order_relaxed);
    const float m = mix.load(std::memory_order_relaxed);
    const double wetTarget = on ? (double) m : 0.0;
    const double dryTarget = on ? 1.0 - (double) m : 1.0;
    const float cents = getTargetCents();
    shifter.setShiftCents(on ? cents : 0.0f);

    const bool settledBypass = ! on && wetGain <= 0.0 && dryGain >= 1.0 && ! shifter.isActive();
    if (settledBypass)
    {
        // Keeps the shifter's history warm and leaves the samples untouched.
        shifter.process(mono, numSamples);
        active.store(false, std::memory_order_relaxed);
        return;
    }
    active.store(true, std::memory_order_relaxed);

    int done = 0;
    while (done < numSamples)
    {
        const int n = std::min(numSamples - done, (int) dry.size());
        float* x = mono + done;
        std::copy(x, x + n, dry.begin());
        shifter.process(x, n);   // x now holds the wet signal
        for (int i = 0; i < n; ++i)
        {
            if (wetGain < wetTarget) wetGain = std::min(wetTarget, wetGain + gainStep);
            else if (wetGain > wetTarget) wetGain = std::max(wetTarget, wetGain - gainStep);
            if (dryGain < dryTarget) dryGain = std::min(dryTarget, dryGain + gainStep);
            else if (dryGain > dryTarget) dryGain = std::max(dryTarget, dryGain - gainStep);
            x[i] = (float) (dryGain * dry[(size_t) i] + wetGain * x[i]);
        }
        done += n;
    }
}
