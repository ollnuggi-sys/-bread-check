# 빵 검수 앱 · 회원 / 로그인 / 승인 시스템 설치 안내

사장님, 이 문서는 **다른 지점 사장님들이 빵 검수 앱을 쓰려면** 필요한 준비를 순서대로 적은 것입니다.
한 번만 해 두면 그다음부터는 자동으로 돌아갑니다.

> **지금 상태**
> - 지금 쓰시는 앱 주소(`https://ollnuggi-sys.github.io/-bread-check/`)는 **하나도 바뀌지 않았습니다.**
> - 새 코드는 `feat/auth-membership` 브랜치와 **Pull request #1** 에 올려 두었습니다.
> - `config.js`의 두 값이 비어 있는 동안에는, 이 코드를 `main`에 합쳐도 **앱은 지금과 똑같이 로그인 없이** 동작합니다.
>   → 내일(12/9) 입고 검수에 지장이 없습니다.

---

## 한눈에 보기

| 순서 | 할 일 | 걸리는 시간 |
|---|---|---|
| 1 | Supabase 가입 + 프로젝트 만들기 (GitHub 계정으로 로그인) | 2분 |
| 2 | `supabase/schema.sql` 붙여 넣고 실행 | 1분 |
| 3 | 이메일 확인 끄기 (가입 즉시 쓰기) | 30초 |
| 4 | Edge Function 두 개 올리기 + 키 넣기 | 3분 |
| 5 | PR 합치고 `config.js`에 주소·열려 있는 키 두 개 채우기 | 2분 |
| 6 | 사장님 계정을 ‘사장님’으로 지정 | 1분 |
| 7 | (선택) 카카오톡 알림 연결 | 10분 |

1~6번만 하면 **가입 → 승인 → 사용**이 바로 됩니다. 7번은 “새 회원이 가입하면 카톡으로 알려 주기”입니다.
7번을 안 해도 앱의 ‘사장님’ 화면에 **승인 대기 N명** 숫자가 뜨므로 승인은 할 수 있습니다.

---

## 1. Supabase 프로젝트 만들기

Supabase는 회원 정보(이메일·비밀번호·지점명)를 안전하게 보관해 주는 무료 서비스입니다.
**AI 키와 달리 카드 등록이 필요 없고, 무료 한도로 충분합니다** (회원 수백 명, 한 달 수만 회 요청).

1. https://supabase.com 접속 → **Start your project**
2. **Continue with GitHub** → 사장님 GitHub(`ollnuggi-sys`)으로 로그인
3. **New project**
   - Name: `bread-check`
   - Database Password: 아무거나 길게 (예: `bread-check-2026!`) — **따로 적어 두세요**
   - Region: **Northeast Asia (Seoul)**
   - Plan: **Free**
4. **Create new project** → 2~3분 기다립니다.

## 2. 표(데이터베이스) 만들기

1. 왼쪽 메뉴에서 **SQL Editor** 클릭
2. 이 저장소의 `supabase/schema.sql` 파일 내용을 **전부 복사**해서 붙여 넣기
3. 오른쪽 아래 **Run** (또는 Ctrl+Enter)
4. `Success. No rows returned` 같은 메시지가 나오면 성공입니다.

> 이 파일이 만드는 것: 회원 표(`profiles`), 알림 기록 표, 사장님 전용 승인 기능, 회원이 남의 정보를 못 보게 하는 보안 규칙(RLS).
> 여러 번 실행해도 안전합니다.

## 3. 이메일 확인 끄기 (권장)

그대로 두면 회원이 가입할 때마다 메일 확인 링크를 눌러야 해서 지점 사장님들이 헷갈립니다.

1. **Authentication** → **Sign In / Providers** (또는 **Providers**) → **Email**
2. **Confirm email** 스위치를 **끄기(OFF)**
3. **Save**
4. 같은 화면에서 **Minimum password length** 를 `8` 로 (앱도 8자 이상을 받습니다)

## 4. 서버 함수 두 개 올리기

두 함수는 ① 새 회원 가입을 사장님께 카톡으로 알리고, ② 승인된 회원이 **자기 AI 키 없이** AI를 쓰게 해 줍니다.
AI 키(`GEMINI_API_KEY`)는 **여기(서버)에만** 저장되므로 회원들 폰에는 남지 않습니다.

### 방법 A — Dashboard에서 붙여 넣기 (터미널 필요 없음)

1. **Edge Functions** → **Deploy a new function** → **Via Editor**
2. 함수 이름 `gemini-proxy` → 파일 내용에 `supabase/functions/gemini-proxy/index.ts` 를 그대로 붙여 넣기
   - **Verify JWT**: 켜둔 채로 두세요 (로그인한 회원만 부를 수 있게)
   - **Deploy**
3. 다시 **Deploy a new function** → 이름 `notify-signup` → `supabase/functions/notify-signup/index.ts` 붙여 넣기
   - **Verify JWT**: **끄기** (카톡 알림용 웹훅도 이 함수를 부르기 때문입니다. 함수 안에서 직접 확인합니다)
   - **Deploy**
4. **Edge Functions** → **Secrets** (또는 Project Settings → Edge Functions → Secrets) 에 아래를 추가

| 이름 | 값 |
|---|---|
| `GEMINI_API_KEY` | 사장님이 쓰시는 Gemini 키 (`AIza…`) |
| `DAILY_LIMIT` | `20` (무료 회원 하루 사용 횟수. 넉넉하게 하려면 30~40) |
| `KAKAO_REST_API_KEY` | (7번에서) 카카오 REST API 키 |
| `KAKAO_REFRESH_TOKEN` | (7번에서) 카카오 refresh token |
| `NOTIFY_SECRET` | 아무 긴 문자열 (예: `bread-2026-secret`) — DB 웹훅을 쓸 때만 |
| `ADMIN_URL` | `https://ollnuggi-sys.github.io/-bread-check/?admin=1` |

### 방법 B — 컴퓨터에서 명령어로 (Supabase CLI)

```bash
npm i -g supabase
supabase login                      # 브라우저가 열리면 로그인
supabase link --project-ref <프로젝트ref>   # Dashboard 주소의 https://supabase.com/dashboard/project/<여기>
supabase functions deploy gemini-proxy
supabase functions deploy notify-signup --no-verify-jwt
supabase secrets set GEMINI_API_KEY=AIza... DAILY_LIMIT=20 ADMIN_URL=https://ollnuggi-sys.github.io/-bread-check/?admin=1
```

> 요금제별 하루 한도는 `gemini-proxy/index.ts` 위쪽 `PLAN_LIMITS` 에 있습니다.
> 지금은 무료(free) 20회 · 체험(trial) 30회 · 기본(basic) 60회 · 프로(pro) 150회 · 사장님(owner) 500회입니다.
> 검수 한 번에 명세서 1회 + 박스 사진 장수만큼 쓰므로, 39박스 6장이면 7회입니다.

## 5. 브랜치 합치기 · 주소와 열려 있는 키 넣기

**먼저 합쳐도 앱은 그대로입니다** (`config.js`가 비어 있으니까요). 합친 뒤에 값을 채우면 그때 켜집니다.

1. GitHub 저장소 → **Pull requests** → **#1 회원·로그인·승인 시스템** → **Merge pull request**
   - 1~2분 뒤 GitHub Pages가 새 버전을 배포합니다. 이때까지는 예전과 똑같이 동작합니다.
2. Supabase → **Project Settings** → **API** (또는 **API Keys**) 에서 두 값을 복사
   - **Project URL**: `https://xxxxxxxx.supabase.co`
   - **anon public** 키: `eyJhbGciOi…` (길고 김)
3. GitHub 저장소에서 `config.js` 열기 → 오른쪽 위 **연필(Edit)** → 두 값 채우기

```js
window.BC_CONFIG = {
  SUPABASE_URL: 'https://xxxxxxxx.supabase.co',
  SUPABASE_ANON_KEY: 'eyJhbGciOi…',
  APP_URL: 'https://ollnuggi-sys.github.io/-bread-check/'
};
```

4. **Commit changes** → 1~2분 기다리기
5. 휴대폰에서 앱을 열고 **새로고침** (홈 화면 아이콘으로 열었다면 앱을 완전히 닫았다가 다시 열기)
   → **로그인 화면**이 나오면 성공입니다.

> ⚠️ `anon` 키는 **공개되어도 되는** 열쇠입니다. 절대 넣으면 안 되는 것은
> **service_role 키**와 **Gemini 키**입니다. 그 둘은 서버(Edge Function 비밀값)에만 둡니다.
>
> 마음에 안 들면 `config.js`의 두 값을 다시 비우고 Commit 하면 회원 기능이 꺼지고 예전 앱으로 돌아갑니다.

## 6. 사장님 계정을 ‘사장님’으로 만들기

사장님 계정만 승인 화면을 볼 수 있습니다. **가입 → 지정 → 다시 로그인** 순서입니다.

1. 앱에서 **회원가입 · 승인 신청** → 사장님 정보로 가입 (지점명: `남한산성입구역점`)
2. Supabase → **SQL Editor** → 아래를 사장님 이메일로 바꿔 실행

```sql
update public.profiles
   set role = 'admin', status = 'approved', approved_at = now()
 where email = '사장님이메일@example.com';
```

3. 앱에서 **로그아웃 → 다시 로그인** → 아래쪽 탭에 **🔑 사장님** 이 생깁니다.

> 사모님(또는 다른 지점 사장님)에게도 승인 권한을 주고 싶으면, 그 사람이 가입한 뒤
> 사장님 화면에서 **‘사장님 권한’** 버튼을 누르면 됩니다. (되돌리려면 ‘권한 빼기’)

## 7. (선택) 카카오톡 ‘나에게 보내기’ 알림

새 회원이 가입하면 사장님 카카오톡으로 “🍞 빵 검수 앱 가입 신청 / 닉네임 (이름) / 지점 / 연락처”가 옵니다.
**안 해도 승인 대기 숫자는 앱에 뜹니다.**

1. https://developers.kakao.com → 카카오 계정으로 로그인 → **내 애플리케이션** → **애플리케이션 추가하기**
   - 앱 이름: `빵 검수 알림` / 사업자명: `빵집오빠`
2. **앱 키** → **REST API 키** 복사 → 위 4번의 `KAKAO_REST_API_KEY` 에 넣기
3. **제품 설정 → 카카오 로그인** → **활성화 설정 ON**
   - **Redirect URI**: `https://localhost` 등록
4. **카카오 로그인 → 동의항목** → **카카오톡 메시지 전송(talk_message)** → 사용 설정
5. 브라우저 주소창에 아래 주소를 붙여 넣고 로그인·동의 (REST_API_KEY 부분만 바꿔서)

```
https://kauth.kakao.com/oauth/authorize?client_id=REST_API_KEY&redirect_uri=https://localhost&response_type=code&scope=talk_message
```

6. `https://localhost/?code=XXXX` 로 넘어갑니다. 페이지가 안 열려도 괜찮습니다 — 주소창의 **code 값**만 복사
7. 컴퓨터 터미널(맥/리눅스) 또는 PowerShell에서 refresh token 받기

```bash
curl -X POST "https://kauth.kakao.com/oauth/token" \
  -d "grant_type=authorization_code" \
  -d "client_id=REST_API_KEY" \
  -d "redirect_uri=https://localhost" \
  -d "code=여기에_붙여넣기"
```

응답에서 `"refresh_token":"..."` 값을 복사 → Supabase 비밀값 `KAKAO_REFRESH_TOKEN` 에 넣기

8. **함수 다시 배포** (비밀값을 새로 넣었으므로): Dashboard에서 `notify-signup` 을 다시 Deploy
9. 확인: 새 계정으로 가입 → 카카오톡 확인. 안 오면 앱 **🔑 사장님 → 가입 알림 기록** 에 실패 이유가 남습니다.

> 카카오 access token은 6시간마다, refresh token은 2개월마다 만료됩니다.
> `notify-signup` 함수가 access token은 **자동으로 갱신**해 서버에 저장합니다.
> 다만 2개월 넘게 알림이 없으면 refresh token이 만료되니, 그때 5~7번을 다시 하면 됩니다.

---

## 설치 확인 체크리스트

- [ ] 앱을 열면 **로그인 화면**이 뜬다
- [ ] **회원가입 · 승인 신청**에서 이메일·비밀번호·닉네임·이름·지점명·연락처를 넣으면 **“승인을 기다리고 있어요”** 화면이 뜬다
- [ ] 사장님 계정으로 로그인하면 **🔑 사장님** 탭 → **승인 대기 1** 이 보인다
- [ ] **승인** 을 누르면 그 회원 폰에서 15초 안에 대기 화면이 사라지고 앱이 열린다
- [ ] 승인된 회원이 **API 키를 넣지 않아도** 검수 시작이 된다 (AI 사용)
- [ ] 설정 맨 위 **내 계정** 카드에 “회원 인증으로 AI 사용 · 오늘 AI 3/20회” 처럼 보인다
- [ ] (카톡 연결 시) 가입할 때마다 사장님 카톡으로 알림이 온다

## 막혔을 때

| 증상 | 원인 · 해결 |
|---|---|
| 로그인 화면이 안 뜨고 예전 앱이 그대로 | `config.js` 두 값이 비었거나, 브랜치가 `main`에 안 합쳐졌거나, 폰의 앱 캐시가 남음 → 앱을 완전히 닫고 다시 열기 |
| 로그인했는데 “승인을 기다리고 있어요”에서 안 넘어감 | 정상입니다. 사장님이 승인해야 합니다. 승인 후 ‘승인 확인’ 또는 15초 대기 |
| 사장님 탭이 안 보임 | 6번 `update` 문 실행 여부 확인. 이메일 오타 확인. 실행 후 **로그아웃 → 다시 로그인** |
| `회원 목록을 읽지 못했어요 (403)` | 그 계정이 아직 `admin`이 아니거나 `status`가 `approved`가 아님 |
| AI가 “아직 승인 대기 중” 이라고 함 | 프로필 `status`가 `approved`인지 확인 |
| AI가 “오늘 쓸 수 있는 횟수를 모두 썼어요” | 무료 한도(기본 20회) 소진. `DAILY_LIMIT`를 올리거나 다음 날 사용, 또는 설정에서 내 Gemini 키 사용 |
| 회원이 자기 키를 넣고 싶어 함 | 설정 → **내 계정** 카드 → **내 Gemini 키로 직접 쓰기** 체크 |
| 카톡이 안 옴 | **사장님 → 가입 알림 기록** 의 빨간 ‘실패’ 줄 확인. `talk_message` 동의항목, refresh token 만료 여부 확인 |

## 데이터·요금 메모

- 회원 정보(이메일·연락처·지점)와 사용량은 Supabase 서울 리전에 저장됩니다.
- 무료 한도: 데이터베이스 500MB, Edge Function 월 50만 회 호출 — 회원 수십 명 규모에서 충분합니다.
- AI 사용료는 사장님 Gemini 키로 나갑니다. 회원별 하루 한도로 통제되며, 회원이 쓴 횟수는 사장님 화면에서 보입니다.
- 나중에 유료 회원을 받게 되면: `profiles.plan` / `payment_status` 값만 바꾸면 되고,
  결제 웹훅이 오면 `public.approve_by_payment(email, plan, payment)` 함수를 부르면 **자동 승인**됩니다.
  (지금은 쓰지 않습니다. 구조만 미리 넣어 두었습니다.)

## 파일 안내

| 파일 | 내용 |
|---|---|
| `supabase/schema.sql` | 회원 표·보안 규칙·승인 함수·사용량 함수 (SQL Editor에 붙여 넣는 파일) |
| `supabase/functions/notify-signup/index.ts` | 가입 알림 → 카카오톡 ‘나에게 보내기’ (실패해도 가입은 그대로) |
| `supabase/functions/gemini-proxy/index.ts` | 승인 확인 + 하루 사용량 확인 + Gemini 대신 호출 |
| `config.js` | Supabase 주소·anon 키 (비어 있으면 회원 기능 꺼짐) |
| `auth.js`, `auth.css` | 로그인·가입·승인 대기·사장님 화면 |
| `index.html` | 위 세 줄만 연결 (`apiConfigured` · `askJSON` · `boot`) |
