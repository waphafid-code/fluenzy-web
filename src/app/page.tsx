export default function HomePage() {
  return (
    <main className="min-h-screen bg-[#FAF7F2] text-[#18181B] flex items-center justify-center p-6">
      <div className="max-w-md w-full rounded-2xl border-2 border-[#18181B] bg-white p-6 space-y-4">
        <div className="inline-block rounded-lg bg-[#0F766E] px-3 py-1 text-xs font-bold text-white">
          Fluenzy Mobile API Gateway
        </div>
        <h1 className="text-xl font-bold">Layanan Backend Aktif</h1>
        <p className="text-sm text-[#52525B] leading-relaxed">
          Endpoint ini berjalan sebagai gateway serverless khusus untuk aplikasi mobile Android
          Fluenzy (transkripsi suara, obrolan AI terarah, TTS, dan ekspor CSV penelitian).
        </p>
        <div className="rounded-xl bg-[#F4F4F5] p-3 text-xs font-mono text-[#27272A] space-y-1">
          <div>GET /api/v1/health</div>
          <div>POST /api/v1/audio/transcriptions</div>
          <div>POST /api/v1/audio/speech</div>
          <div>POST /api/v1/chat</div>
          <div>GET /api/v1/research/export</div>
        </div>
      </div>
    </main>
  );
}
