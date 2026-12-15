// Standalone tests for WhammyShifter (src/audio/WhammyShifter.*): whammy-range
// pitch accuracy (+/-1 and +/-2 octaves), bit-exact bypass, dry/wet mix, pedal
// sweeps without splice clicks, and clean disengage. No JUCE; plain checks with a
// non-zero exit on failure.
#include "../../src/audio/WhammyShifter.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <vector>

namespace
{
constexpr double kSr = 48000.0;
constexpr double kPi = 3.14159265358979323846;
constexpr int kBlock = 256;
int failures = 0;

void check(bool ok, const char* what)
{
    if (! ok)
    {
        std::printf("FAIL: %s\n", what);
        ++failures;
    }
}

// Guitar-ish harmonic tone (1/n^1.2 partials below 8 kHz).
std::vector<float> tone(double hz, double seconds)
{
    std::vector<float> v((size_t) (seconds * kSr));
    for (size_t i = 0; i < v.size(); ++i)
    {
        double s = 0.0;
        for (int n = 1; n * hz < 8000.0; ++n)
            s += std::sin(2.0 * kPi * hz * n * (double) i / kSr) / std::pow((double) n, 1.2);
        v[i] = (float) (0.25 * s);
    }
    return v;
}

// Fundamental by normalized autocorrelation (first peak within 90% of the best).
double f0(const float* x, int n, double lo, double hi)
{
    const int tmin = (int) (kSr / hi), tmax = (int) (kSr / lo);
    const int w = n - tmax - 1;
    std::vector<double> r((size_t) tmax + 2, 0.0);
    double best = -1.0;
    for (int t = tmin; t <= tmax; ++t)
    {
        double d = 0, e1 = 0, e2 = 0;
        for (int i = 0; i < w; ++i) { d += x[i] * x[i + t]; e1 += x[i] * x[i]; e2 += x[i + t] * x[i + t]; }
        r[(size_t) t] = d / std::sqrt(e1 * e2 + 1e-12);
        best = std::max(best, r[(size_t) t]);
    }
    int bt = tmin;
    for (int t = tmin + 1; t < tmax; ++t)
        if (r[(size_t) t] > 0.9 * best && r[(size_t) t] >= r[(size_t) t - 1] && r[(size_t) t] >= r[(size_t) t + 1]) { bt = t; break; }
    const double ym = r[(size_t) bt - 1], y0 = r[(size_t) bt], yp = r[(size_t) bt + 1];
    const double den = ym - 2 * y0 + yp;
    return kSr / (bt + (den < 0 ? 0.5 * (ym - yp) / den : 0.0));
}

void runBlocks(WhammyShifter& w, std::vector<float>& x, size_t from = 0, size_t to = SIZE_MAX)
{
    to = std::min(to, x.size());
    for (size_t pos = from; pos < to; pos += kBlock)
        w.process(x.data() + pos, (int) std::min<size_t>(kBlock, to - pos));
}

WhammyShifter::Params mode(float heel, float toe, float position = 1.0f, float mix = 1.0f)
{
    WhammyShifter::Params p;
    p.enabled = true;
    p.heelCents = heel;
    p.toeCents = toe;
    p.position = position;
    p.mix = mix;
    return p;
}
} // namespace

int main()
{
    // Off: bit-exact.
    {
        WhammyShifter w;
        w.prepare(kSr, kBlock);
        const auto in = tone(220.0, 0.5);
        auto x = in;
        runBlocks(w, x);
        check(x == in, "disabled whammy is bit-exact");
        check(! w.isActive(), "disabled whammy reports inactive");
    }

    // Whammy intervals: pitch within 6 cents, bounded, latency under 25 ms.
    for (double hz : { 110.0, 220.0, 440.0 })
        for (float cents : { 1200.0f, -1200.0f, 2400.0f, -2400.0f })
        {
            const double expect = hz * std::pow(2.0, cents / 1200.0);
            if (expect < 50.0) continue;   // below the detector's useful range
            WhammyShifter w;
            w.prepare(kSr, kBlock);
            w.setParams(mode(0.0f, cents));
            auto x = tone(hz, 1.5);
            runBlocks(w, x);
            double worst = 0.0;
            for (size_t s = (size_t) (0.5 * kSr); s + 4096 < x.size(); s += 4800)
            {
                const double f = f0(&x[s], 4096, expect / 1.5, expect * 1.5);
                worst = std::max(worst, std::abs(1200.0 * std::log2(f / expect)));
            }
            char msg[128];
            std::snprintf(msg, sizeof msg, "%.0f Hz %+.0f c within 6 cents (got %.1f)", hz, cents, worst);
            check(worst <= 6.0, msg);
            float peak = 0.0f;
            bool finite = true;
            for (float v : x) { peak = std::max(peak, std::abs(v)); finite = finite && std::isfinite(v); }
            check(finite, "whammy output finite");
            check(peak < 1.5f, "whammy output bounded");
            const double latMs = w.getLatencySamples() * 1000.0 / kSr;
            std::snprintf(msg, sizeof msg, "%.0f Hz %+.0f c latency under 25 ms (got %.1f)", hz, cents, latMs);
            check(latMs > 0.0 && latMs < 25.0, msg);
        }

    // Heel down in a heel=0 mode: no shift, output equals the dry signal.
    {
        WhammyShifter w;
        w.prepare(kSr, kBlock);
        w.setParams(mode(0.0f, 1200.0f, 0.0f));
        const auto in = tone(220.0, 0.5);
        auto x = in;
        runBlocks(w, x);
        double maxErr = 0.0;
        for (size_t i = 0; i < x.size(); ++i) maxErr = std::max(maxErr, (double) std::abs(x[i] - in[i]));
        check(maxErr < 1e-5, "heel position with a 0-cent heel passes the dry signal");
    }

    // Harmony mix 0.5: both the dry pitch and the fifth are present.
    {
        WhammyShifter w;
        w.prepare(kSr, kBlock);
        w.setParams(mode(700.0f, 700.0f, 1.0f, 0.5f));
        std::vector<float> x((size_t) kSr);
        for (size_t i = 0; i < x.size(); ++i) x[i] = 0.5f * (float) std::sin(2.0 * kPi * 220.0 * (double) i / kSr);
        runBlocks(w, x);
        auto bin = [&](double hz) {
            double re = 0, im = 0;
            for (size_t i = (size_t) (0.5 * kSr); i < x.size(); ++i)
            {
                re += x[i] * std::cos(2 * kPi * hz * (double) i / kSr);
                im += x[i] * std::sin(2 * kPi * hz * (double) i / kSr);
            }
            return std::sqrt(re * re + im * im);
        };
        const double dryMag = bin(220.0), fifth = bin(220.0 * std::pow(2.0, 7.0 / 12.0)), off = bin(300.0);
        check(dryMag > 10.0 * off && fifth > 10.0 * off, "harmony mix keeps the dry note and adds the fifth");
    }

    // Pedal sweep heel->toe->heel at +2 octaves: no splice clicks.
    {
        WhammyShifter w;
        w.prepare(kSr, kBlock);
        auto p = mode(0.0f, 2400.0f, 0.0f);
        w.setParams(p);
        std::vector<float> x((size_t) (1.6 * kSr));
        for (size_t i = 0; i < x.size(); ++i) x[i] = 0.5f * (float) std::sin(2.0 * kPi * 220.0 * (double) i / kSr);
        float maxStep = 0.0f;
        float prev = 0.0f;
        for (size_t pos = 0; pos < x.size(); pos += kBlock)
        {
            const double t = (double) pos / kSr;
            // 0.2 s rest, 0.4 s up, 0.4 s hold, 0.4 s down.
            const double pos01 = t < 0.2 ? 0.0 : t < 0.6 ? (t - 0.2) / 0.4 : t < 1.0 ? 1.0 : std::max(0.0, 1.0 - (t - 1.0) / 0.4);
            p.position = (float) pos01;
            w.setParams(p);
            const int n = (int) std::min<size_t>(kBlock, x.size() - pos);
            w.process(x.data() + pos, n);
            for (int i = 0; i < n; ++i) { maxStep = std::max(maxStep, std::abs(x[pos + i] - prev)); prev = x[pos + i]; }
        }
        // A 0.5-amplitude sine at 880 Hz moves at most ~0.058 per sample.
        char msg[96];
        std::snprintf(msg, sizeof msg, "pedal sweep has no clicks (max step %.3f)", maxStep);
        check(maxStep < 0.15f, msg);
    }

    // Disable: fades out, then is bit-exact again.
    {
        WhammyShifter w;
        w.prepare(kSr, kBlock);
        w.setParams(mode(0.0f, -1200.0f));
        auto x = tone(220.0, 0.5);
        runBlocks(w, x);
        auto off = w.getParams();
        off.enabled = false;
        w.setParams(off);
        auto fade = tone(220.0, 0.2);
        runBlocks(w, fade);
        const auto in = tone(220.0, 0.3);
        auto y = in;
        runBlocks(w, y);
        check(y == in, "disabled again after the fade is bit-exact");
        check(! w.isActive(), "inactive after disengage");
    }

    if (failures == 0) std::printf("whammy: all checks passed\n");
    return failures == 0 ? 0 : 1;
}
