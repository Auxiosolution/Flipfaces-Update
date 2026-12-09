<?php

namespace App\Http\Controllers;

use App\Models\User;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Str;
use Illuminate\View\View;

/**
 * Signing in to the FlipFaces desktop app through the normal web browser.
 *
 * Google doesn't allow its sign-in page inside desktop apps, so the app opens
 * /desktop/sign-in?challenge=… in the browser. Once the person is signed in
 * there (Google or password), we give the browser a one-time code to pass
 * back to the app (zaraface://signed-in?code=…). The app then sends the code
 * and its secret "verifier" to complete(), from inside its own window. The
 * challenge is the SHA-256 of the verifier, so a program that grabs the link
 * can't use the code without the secret, which never leaves the app.
 */
class DesktopSignInController extends Controller
{
    /** How long the one-time code works. */
    public const CODE_SECONDS = 120;

    public function show(Request $request): View
    {
        $challenge = (string) $request->query('challenge', '');
        abort_unless(preg_match('/^[A-Za-z0-9_-]{43}$/', $challenge) === 1, 404);

        $code = Str::random(48);
        Cache::put(self::cacheKey($code), [
            'user_id' => $request->user()->id,
            'challenge' => $challenge,
        ], self::CODE_SECONDS);

        return view('desktop.sign-in', [
            'appLink' => 'flipfaces://signed-in?code='.$code,
            'email' => $request->user()->email,
        ]);
    }

    public function complete(Request $request): JsonResponse
    {
        $data = $request->validate([
            'code' => ['required', 'string', 'max:128'],
            'verifier' => ['required', 'string', 'min:43', 'max:128'],
        ]);

        // Single use: the code is removed as it's read, and only the request that
        // records it as used can continue. Cache::add() is atomic (on the database
        // store it's an insert into a unique key), so two requests sent at the same
        // moment can't both get in, even though reading and removing aren't.
        $key = self::cacheKey($data['code']);
        $entry = Cache::pull($key);
        $claimed = is_array($entry) && Cache::add($key.':used', true, self::CODE_SECONDS);
        $challenge = rtrim(strtr(base64_encode(hash('sha256', $data['verifier'], true)), '+/', '-_'), '=');
        if (! $claimed || ! hash_equals($entry['challenge'], $challenge)) {
            return response()->json(['message' => 'That sign-in link has expired. Please try again.'], 422);
        }

        $user = User::find($entry['user_id']);
        if (! $user || ! $user->canUseAccount()) {
            return response()->json(['message' => 'This account can\'t sign in.'], 403);
        }

        Auth::login($user, remember: true);
        $request->session()->regenerate();

        return response()->json(['redirect' => route('studio', absolute: false)]);
    }

    private static function cacheKey(string $code): string
    {
        return 'desktop-sign-in:'.hash('sha256', $code);
    }
}
