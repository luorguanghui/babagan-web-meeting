// Both textures are BGRA8_UNORM. Load the full pixel, including the cursor,
// without filtering. A changed pixel anywhere in the frame vetoes the skip.
Texture2D<float4> older : register(t0);
Texture2D<float4> newer : register(t1);
RWBuffer<uint> changed : register(u0);
groupshared uint different;

[numthreads(16, 16, 1)]
void main(uint3 pos : SV_DispatchThreadID, uint lane : SV_GroupIndex)
{
    if (lane == 0) different = 0;
    GroupMemoryBarrierWithGroupSync();
    // Out-of-bounds loads in the partial edge groups return zero on both sides.
    if (any(older.Load(int3(pos.xy, 0)) != newer.Load(int3(pos.xy, 0))))
        InterlockedOr(different, 1);
    GroupMemoryBarrierWithGroupSync();
    if (lane == 0 && different) InterlockedOr(changed[0], 1);
}
