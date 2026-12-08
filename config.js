/* ═══════════════════════════════════════════════════════════════════════════
   빵 입고 검수 · 앱 설정

   아래 두 값이 비어 있으면 앱은 지금처럼 ‘로그인 없이’ 그대로 동작합니다.
   Supabase 프로젝트를 만들고 두 값을 채우는 순간부터 회원 가입·승인 기능이 켜집니다.
   (SETUP_GUIDE.md 참고)

   ⚠️ 여기에 들어가는 anon key 는 공개되어도 되는 열쇠입니다.
      실제 AI 키(GEMINI_API_KEY)와 서비스 키는 절대 여기에 넣지 마세요. 서버(Edge Function)에만 둡니다.
   ═══════════════════════════════════════════════════════════════════════════ */
window.BC_CONFIG = {
  SUPABASE_URL: '',        // 예: 'https://abcdefghijk.supabase.co'
  SUPABASE_ANON_KEY: '',   // 예: 'eyJhbGciOiJIUzI1NiIsInR5cCI6...'  (anon public key)

  APP_URL: 'https://ollnuggi-sys.github.io/-bread-check/'
};
