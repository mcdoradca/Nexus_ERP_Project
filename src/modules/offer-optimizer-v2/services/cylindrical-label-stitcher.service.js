const sharp = require('sharp');

const DEFAULT_THETA_MAX_DEG = 76;
const DEFAULT_TARGET_HEIGHT = 960;
const DEFAULT_PROXY_HEIGHT = 240;
const DEFAULT_MIN_LINK_SCORE = 0.36;
const DEFAULT_AVG_LINK_SCORE = 0.42;
const DEFAULT_MIN_GRAD_SCORE = 0.28;
const DEFAULT_MAX_ASPECT_DELTA = 1.45;
const DEFAULT_FEATHER_PX = 8;
const MAX_PANORAMA_WIDTH = 3600;

/**
 * Unwraps a single cylindrical package image using inverse orthographic projection (arcsin)
 * after trimming uniform studio margins, and prepares a downscaled gradient proxy for overlap matching.
 */
async function unwrapCylinderImage(buffer, {
    thetaMaxDeg = DEFAULT_THETA_MAX_DEG,
    targetHeight = DEFAULT_TARGET_HEIGHT,
    trimThreshold = 22
} = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 100) {
        return null;
    }

    let trimmedBuf = buffer;
    try {
        const trimmed = await sharp(buffer)
            .trim({ threshold: trimThreshold })
            .png()
            .toBuffer({ resolveWithObject: true });
        if (trimmed?.info?.width >= 80 && trimmed?.info?.height >= 80) {
            trimmedBuf = trimmed.data;
        }
    } catch (_) {
        // Fallback to raw buffer when margins are not uniform
    }

    const meta = await sharp(trimmedBuf).metadata();
    const origW = meta?.width || 0;
    const origH = meta?.height || 0;
    if (origW < 60 || origH < 80) {
        return null;
    }

    const trimmedAspect = origH / origW;
    const scale = targetHeight / origH;
    const scaledW = Math.max(80, Math.round(origW * scale));
    const scaledH = targetHeight;

    const { data: src, info } = await sharp(trimmedBuf)
        .resize({ width: scaledW, height: scaledH, fit: 'fill', kernel: 'lanczos3' })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const W = info.width;
    const H = info.height;
    const thetaMax = (thetaMaxDeg * Math.PI) / 180;
    const outW = Math.max(80, Math.round(W * thetaMax));
    const out = Buffer.alloc(outW * H * 4);
    const fullGray = new Uint8Array(outW * H);

    const srcXMap = new Float32Array(outW);
    for (let x = 0; x < outW; x++) {
        const theta = -thetaMax + (x / Math.max(1, outW - 1)) * (2 * thetaMax);
        srcXMap[x] = ((Math.sin(theta) + 1) * 0.5) * (W - 1);
    }

    for (let y = 0; y < H; y++) {
        const srcRow = y * W * 4;
        const dstRow = y * outW * 4;
        const gRow = y * outW;
        for (let x = 0; x < outW; x++) {
            const sx = srcXMap[x];
            const x0 = Math.floor(sx);
            const x1 = Math.min(W - 1, x0 + 1);
            const fx = sx - x0;
            const i0 = srcRow + x0 * 4;
            const i1 = srcRow + x1 * 4;
            const d = dstRow + x * 4;

            const r = Math.round(src[i0] * (1 - fx) + src[i1] * fx);
            const g = Math.round(src[i0 + 1] * (1 - fx) + src[i1 + 1] * fx);
            const b = Math.round(src[i0 + 2] * (1 - fx) + src[i1 + 2] * fx);

            out[d] = r;
            out[d + 1] = g;
            out[d + 2] = b;
            out[d + 3] = 255;
            fullGray[gRow + x] = (r * 77 + g * 150 + b * 29) >> 8;
        }
    }

    const proxyH = Math.min(DEFAULT_PROXY_HEIGHT, H);
    const proxyScale = proxyH / H;
    const proxyW = Math.max(30, Math.round(outW * proxyScale));
    const { data: gray } = await sharp(out, { raw: { width: outW, height: H, channels: 4 } })
        .resize({ width: proxyW, height: proxyH, fit: 'fill' })
        .grayscale()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const grad = new Float32Array(proxyW * proxyH);
    for (let y = 1; y < proxyH - 1; y++) {
        for (let x = 1; x < proxyW - 1; x++) {
            const idx = y * proxyW + x;
            const gx = gray[idx + 1] - gray[idx - 1];
            const gy = gray[idx + proxyW] - gray[idx - proxyW];
            grad[idx] = Math.sqrt(gx * gx + gy * gy);
        }
    }

    return {
        raw: out,
        fullGray,
        width: outW,
        height: H,
        proxyW,
        proxyH,
        proxyScale,
        gray,
        grad,
        trimmedAspect,
        origW,
        origH
    };
}

function refineOverlapFullRes(leftView, rightView, coarseOvFull, coarseDyFull) {
    const H = Math.min(leftView.height, rightView.height);
    const yStart = Math.floor(H * 0.25);
    const yEnd = Math.floor(H * 0.95);
    const wL = leftView.width;
    const wR = rightView.width;
    const minWidth = Math.min(wL, wR);

    let best = { score: -1, ov: coarseOvFull, dy: coarseDyFull };
    const ovMin = Math.max(20, coarseOvFull - 8);
    const ovMax = Math.min(minWidth - 10, coarseOvFull + 8);

    for (let ov = ovMin; ov <= ovMax; ov++) {
        const margin = Math.max(6, Math.floor(ov * 0.15));
        const cmpW = ov - 2 * margin;
        if (cmpW < 16) continue;

        for (let dy = coarseDyFull - 3; dy <= coarseDyFull + 3; dy++) {
            let sA = 0, sB = 0, sA2 = 0, sB2 = 0, sAB = 0, n = 0;
            const xL0 = wL - ov + margin;
            const xR0 = margin;

            for (let y = yStart; y < yEnd; y += 3) {
                const y2 = y + dy;
                if (y2 < 0 || y2 >= H) continue;
                const rL = y * wL + xL0;
                const rR = y2 * wR + xR0;
                for (let k = 0; k < cmpW; k += 2) {
                    const a = leftView.fullGray[rL + k];
                    const b = rightView.fullGray[rR + k];
                    sA += a;
                    sB += b;
                    sA2 += a * a;
                    sB2 += b * b;
                    sAB += a * b;
                    n++;
                }
            }

            if (n < 100) continue;
            const cov = sAB - (sA * sB) / n;
            const varA = sA2 - (sA * sA) / n;
            const varB = sB2 - (sB * sB) / n;
            const score = (varA > 1e-3 && varB > 1e-3) ? cov / Math.sqrt(varA * varB) : 0;
            if (score > best.score) {
                best = { score, ov, dy };
            }
        }
    }

    return best;
}

/**
 * Finds the best horizontal overlap (leftView right-edge against rightView left-edge)
 * using coarse gradient+luminance ZNCC on the proxy, followed by full-res refinement.
 */
function findOptimalOverlap(leftView, rightView) {
    const H = Math.min(leftView.proxyH, rightView.proxyH);
    const yStart = Math.floor(H * 0.20);
    const yEnd = Math.floor(H * 0.95);
    const wL = leftView.proxyW;
    const wR = rightView.proxyW;
    const minProxyW = Math.min(wL, wR);
    const minOv = Math.max(12, Math.floor(minProxyW * 0.16));
    const maxOv = Math.floor(minProxyW * 0.72);
    const edgeMargin = Math.max(2, Math.floor(minProxyW * 0.04));

    let best = {
        score: -1,
        gradScore: -1,
        grayScore: -1,
        overlapProxy: 0,
        dyProxy: 0
    };

    for (let ov = minOv; ov <= maxOv; ov++) {
        const cmpW = ov - 2 * edgeMargin;
        if (cmpW < 8) continue;

        for (let dy = -6; dy <= 6; dy += 2) {
            let sumA = 0, sumB = 0, sumA2 = 0, sumB2 = 0, sumAB = 0;
            let gSumA = 0, gSumB = 0, gSumA2 = 0, gSumB2 = 0, gSumAB = 0;
            let n = 0;

            const xL0 = wL - ov + edgeMargin;
            const xR0 = edgeMargin;

            for (let y = yStart; y < yEnd; y += 2) {
                const y2 = y + dy;
                if (y2 < 1 || y2 >= H - 1) continue;
                const rowL = y * wL + xL0;
                const rowR = y2 * wR + xR0;
                for (let k = 0; k < cmpW; k += 2) {
                    const a = leftView.gray[rowL + k];
                    const b = rightView.gray[rowR + k];
                    sumA += a; sumB += b; sumA2 += a * a; sumB2 += b * b; sumAB += a * b;

                    const ga = leftView.grad[rowL + k];
                    const gb = rightView.grad[rowR + k];
                    gSumA += ga; gSumB += gb; gSumA2 += ga * ga; gSumB2 += gb * gb; gSumAB += ga * gb;
                    n++;
                }
            }

            if (n < 50) continue;
            const cov = sumAB - (sumA * sumB) / n;
            const varA = sumA2 - (sumA * sumA) / n;
            const varB = sumB2 - (sumB * sumB) / n;
            const grayScore = (varA > 1e-3 && varB > 1e-3) ? cov / Math.sqrt(varA * varB) : 0;

            const gCov = gSumAB - (gSumA * gSumB) / n;
            const gVarA = gSumA2 - (gSumA * gSumA) / n;
            const gVarB = gSumB2 - (gSumB * gSumB) / n;
            const gradScore = (gVarA > 1e-3 && gVarB > 1e-3) ? gCov / Math.sqrt(gVarA * gVarB) : 0;

            const combined = 0.65 * gradScore + 0.35 * grayScore;
            if (combined > best.score) {
                best = {
                    score: combined,
                    gradScore,
                    grayScore,
                    overlapProxy: ov,
                    dyProxy: dy
                };
            }
        }
    }

    const coarseOvFull = Math.max(20, Math.min(Math.min(leftView.width, rightView.width) - 10, Math.round(best.overlapProxy / leftView.proxyScale)));
    const coarseDyFull = Math.round(best.dyProxy / leftView.proxyScale);

    if (best.score < 0.30) {
        return {
            score: best.score,
            gradScore: best.gradScore,
            grayScore: best.grayScore,
            fineScore: best.score,
            overlapProxy: best.overlapProxy,
            dyProxy: best.dyProxy,
            overlapFull: coarseOvFull,
            dyFull: coarseDyFull
        };
    }

    const refined = refineOverlapFullRes(leftView, rightView, coarseOvFull, coarseDyFull);
    return {
        score: best.score,
        gradScore: best.gradScore,
        grayScore: best.grayScore,
        fineScore: refined.score,
        overlapProxy: best.overlapProxy,
        dyProxy: best.dyProxy,
        overlapFull: refined.ov,
        dyFull: refined.dy
    };
}

function generatePermutations(count) {
    if (count === 2) {
        return [[0, 1], [1, 0]];
    }
    if (count === 3) {
        return [
            [0, 1, 2], [0, 2, 1],
            [1, 0, 2], [1, 2, 0],
            [2, 0, 1], [2, 1, 0]
        ];
    }
    return [];
}

function blendOrderedViewsToCanvas(ordered, links, featherPx = DEFAULT_FEATHER_PX) {
    const xOffsets = [0];
    const yOffsets = [0];
    for (let k = 0; k < ordered.length - 1; k++) {
        xOffsets.push(xOffsets[k] + ordered[k].width - links[k].overlapFull);
        yOffsets.push(yOffsets[k] - links[k].dyFull);
    }

    const rawTotalW = Math.max(...ordered.map((v, k) => xOffsets[k] + v.width));
    if (rawTotalW <= 0 || rawTotalW > MAX_PANORAMA_WIDTH) {
        return null;
    }

    const minY = Math.min(...yOffsets);
    const maxY = Math.max(...ordered.map((v, k) => yOffsets[k] + v.height));
    const totalW = rawTotalW;
    const totalH = maxY - minY;
    const canvas = Buffer.alloc(totalW * totalH * 4, 255);

    const seams = [];
    for (let k = 0; k < ordered.length - 1; k++) {
        const cLeft = xOffsets[k] + ordered[k].width * 0.5;
        const cRight = xOffsets[k + 1] + ordered[k + 1].width * 0.5;
        seams.push(Math.round((cLeft + cRight) * 0.5));
    }

    const sampleView = (viewIdx, x, y) => {
        const v = ordered[viewIdx];
        const lx = x - xOffsets[viewIdx];
        const ly = y - (yOffsets[viewIdx] - minY);
        if (lx < 0 || lx >= v.width || ly < 0 || ly >= v.height) {
            return null;
        }
        const idx = (ly * v.width + lx) * 4;
        return [v.raw[idx], v.raw[idx + 1], v.raw[idx + 2]];
    };

    for (let y = 0; y < totalH; y++) {
        for (let x = 0; x < totalW; x++) {
            let vA = ordered.length - 1;
            let vB = -1;
            let alphaB = 0;

            for (let k = 0; k < seams.length; k++) {
                const s = seams[k];
                if (x < s - featherPx) {
                    vA = k;
                    break;
                }
                if (x <= s + featherPx) {
                    vA = k;
                    vB = k + 1;
                    alphaB = (x - (s - featherPx)) / Math.max(1, 2 * featherPx);
                    break;
                }
            }

            const pA = sampleView(vA, x, y);
            const pB = vB >= 0 ? sampleView(vB, x, y) : null;
            const outIdx = (y * totalW + x) * 4;

            if (pA && pB) {
                canvas[outIdx] = Math.round(pA[0] * (1 - alphaB) + pB[0] * alphaB);
                canvas[outIdx + 1] = Math.round(pA[1] * (1 - alphaB) + pB[1] * alphaB);
                canvas[outIdx + 2] = Math.round(pA[2] * (1 - alphaB) + pB[2] * alphaB);
                canvas[outIdx + 3] = 255;
            } else if (pA || pB) {
                const p = pA || pB;
                canvas[outIdx] = p[0];
                canvas[outIdx + 1] = p[1];
                canvas[outIdx + 2] = p[2];
                canvas[outIdx + 3] = 255;
            }
        }
    }

    return { canvas, totalW, totalH };
}

/**
 * Automatically detects whether 2–3 overlapping rotated photos represent a cylindrical package
 * (bottle/can/spray), determines left-to-right order regardless of upload order, unwraps curvature,
 * and composes a sharp continuous panorama + magnified lower/upper reading strips.
 * Returns { stitched: false, reason } safely when photos represent unrelated flat box sides.
 */
async function stitchCylindricalLabelImages(sideEntries = [], options = {}) {
    const t0 = Date.now();
    const {
        thetaMaxDeg = DEFAULT_THETA_MAX_DEG,
        targetHeight = DEFAULT_TARGET_HEIGHT,
        minLinkThreshold = DEFAULT_MIN_LINK_SCORE,
        avgLinkThreshold = DEFAULT_AVG_LINK_SCORE,
        minGradThreshold = DEFAULT_MIN_GRAD_SCORE,
        maxAspectRatioDelta = DEFAULT_MAX_ASPECT_DELTA,
        featherPx = DEFAULT_FEATHER_PX
    } = options;

    try {
        const buffers = (Array.isArray(sideEntries) ? sideEntries : [])
            .map(entry => (Buffer.isBuffer(entry) ? entry : entry?.buffer))
            .filter(buf => Buffer.isBuffer(buf) && buf.length >= 100);

        if (buffers.length < 2 || buffers.length > 3) {
            return {
                stitched: false,
                reason: 'INVALID_IMAGE_COUNT',
                durationMs: Date.now() - t0
            };
        }

        const views = [];
        for (const buf of buffers) {
            const unwrapped = await unwrapCylinderImage(buf, { thetaMaxDeg, targetHeight });
            if (!unwrapped) {
                return {
                    stitched: false,
                    reason: 'UNWRAP_FAILED_OR_TOO_SMALL',
                    durationMs: Date.now() - t0
                };
            }
            views.push(unwrapped);
        }

        const aspects = views.map(v => v.trimmedAspect);
        const minAspect = Math.min(...aspects);
        const maxAspect = Math.max(...aspects);
        if (minAspect <= 0 || (maxAspect / minAspect) > maxAspectRatioDelta) {
            return {
                stitched: false,
                reason: 'INCOMPATIBLE_ASPECT_RATIOS',
                aspectRatioSpread: Number((maxAspect / Math.max(0.01, minAspect)).toFixed(2)),
                durationMs: Date.now() - t0
            };
        }

        const pairLinks = new Map();
        for (let i = 0; i < views.length; i++) {
            for (let j = 0; j < views.length; j++) {
                if (i === j) continue;
                pairLinks.set(`${i}->${j}`, findOptimalOverlap(views[i], views[j]));
            }
        }

        const perms = generatePermutations(views.length);
        let bestCandidate = null;
        for (const perm of perms) {
            let minLink = Infinity;
            let minGrad = Infinity;
            let sumLink = 0;
            const links = [];

            for (let k = 0; k < perm.length - 1; k++) {
                const link = pairLinks.get(`${perm[k]}->${perm[k + 1]}`);
                links.push(link);
                minLink = Math.min(minLink, link.score);
                minGrad = Math.min(minGrad, link.gradScore);
                sumLink += link.score;
            }

            const avgLink = sumLink / Math.max(1, links.length);
            if (
                !bestCandidate ||
                avgLink > bestCandidate.avgLink + 1e-6 ||
                (Math.abs(avgLink - bestCandidate.avgLink) <= 1e-6 && minLink > bestCandidate.minLink)
            ) {
                bestCandidate = {
                    order: perm,
                    links,
                    minLink,
                    minGrad,
                    avgLink
                };
            }
        }

        if (
            !bestCandidate ||
            bestCandidate.minLink < minLinkThreshold ||
            bestCandidate.avgLink < avgLinkThreshold ||
            bestCandidate.minGrad < minGradThreshold
        ) {
            return {
                stitched: false,
                reason: 'LOW_OVERLAP_CONFIDENCE',
                confidence: bestCandidate ? Number(bestCandidate.avgLink.toFixed(3)) : 0,
                minLinkScore: bestCandidate ? Number(bestCandidate.minLink.toFixed(3)) : 0,
                order: bestCandidate?.order || null,
                durationMs: Date.now() - t0
            };
        }

        const orderedViews = bestCandidate.order.map(idx => views[idx]);
        const blended = blendOrderedViewsToCanvas(orderedViews, bestCandidate.links, featherPx);
        if (!blended) {
            return {
                stitched: false,
                reason: 'PANORAMA_WIDTH_EXCEEDED',
                durationMs: Date.now() - t0
            };
        }

        const { canvas, totalW, totalH } = blended;
        const baseSharp = sharp(canvas, { raw: { width: totalW, height: totalH, channels: 4 } });

        const lowerTop = Math.min(totalH - 40, Math.floor(totalH * 0.45));
        const lowerHeight = Math.max(40, totalH - lowerTop);
        const upperTop = Math.min(totalH - 60, Math.floor(totalH * 0.14));
        const upperHeight = Math.max(60, Math.min(totalH - upperTop, Math.floor(totalH * 0.48)));

        const [fullBuf, lowerBuf, upperBuf] = await Promise.all([
            baseSharp.clone()
                .sharpen({ sigma: 0.7 })
                .jpeg({ quality: 94 })
                .toBuffer(),
            baseSharp.clone()
                .extract({ left: 0, top: lowerTop, width: totalW, height: lowerHeight })
                .resize({ width: Math.min(2400, Math.max(totalW * 2, 1800)), kernel: 'lanczos3', withoutEnlargement: false })
                .sharpen({ sigma: 1.0 })
                .jpeg({ quality: 94 })
                .toBuffer(),
            baseSharp.clone()
                .extract({ left: 0, top: upperTop, width: totalW, height: upperHeight })
                .resize({ width: Math.min(2200, Math.max(totalW * 2, 1600)), kernel: 'lanczos3', withoutEnlargement: false })
                .sharpen({ sigma: 0.9 })
                .jpeg({ quality: 93 })
                .toBuffer()
        ]);

        return {
            stitched: true,
            reason: 'OK',
            imagesStitched: orderedViews.length,
            order: bestCandidate.order,
            confidence: Number(bestCandidate.avgLink.toFixed(3)),
            minLinkScore: Number(bestCandidate.minLink.toFixed(3)),
            panoramaWidth: totalW,
            panoramaHeight: totalH,
            durationMs: Date.now() - t0,
            panoramaImage: {
                label: 'ZDJĘCIE PANORAMICZNE (ZŁOŻONA ROZWINIĘTA ETYKIETA CYLINDRYCZNA — PEŁNY KADR):',
                mimeType: 'image/jpeg',
                base64: fullBuf.toString('base64')
            },
            panoramaLowerZoom: {
                label: 'ZBLIŻENIE PANORAMICZNE (POWIĘKSZONA DOLNA STREFA SKŁADU INCI, OSTRZEŻEŃ I PRODUCENTA):',
                mimeType: 'image/jpeg',
                base64: lowerBuf.toString('base64')
            },
            panoramaUpperZoom: {
                label: 'ZBLIŻENIE PANORAMICZNE GÓRNE (OPIS, SPOSÓB UŻYCIA, NAPISY PIONOWE):',
                mimeType: 'image/jpeg',
                base64: upperBuf.toString('base64')
            }
        };
    } catch (err) {
        return {
            stitched: false,
            reason: `STITCH_ERROR: ${err.message}`,
            durationMs: Date.now() - t0
        };
    }
}

module.exports = {
    unwrapCylinderImage,
    findOptimalOverlap,
    stitchCylindricalLabelImages
};
