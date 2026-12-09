<?php

namespace App\Support;

use Illuminate\Http\Request;

/**
 * Which kind of device a visitor is on, for the "Download for Windows" buttons:
 * Windows PCs get the download, phones and tablets are told to open the site on
 * their PC, and Macs/Linux get "Mac app coming soon".
 *
 * Worked out on the server from the User-Agent, so the right buttons show with
 * no flicker. iPads that pretend to be Macs are corrected in the browser
 * (resources/js/device.js). Unknown visitors (e.g. search engines) see the
 * Windows version, so the download link can still be found.
 */
class Device
{
    public const WINDOWS = 'windows';

    public const MOBILE = 'mobile';

    public const MAC = 'mac';

    public const LINUX = 'linux';

    public static function platform(string $userAgent): string
    {
        return match (true) {
            // First: Android says "Linux", and iPads/phones may mention "Mac OS X".
            (bool) preg_match('/Android|iPhone|iPad|iPod|Mobi|Tablet|Silk|Kindle/i', $userAgent) => self::MOBILE,
            (bool) preg_match('/Windows/', $userAgent) => self::WINDOWS,
            (bool) preg_match('/Macintosh|Mac OS X/', $userAgent) => self::MAC,
            (bool) preg_match('/CrOS|Linux|X11/', $userAgent) => self::LINUX,
            default => self::WINDOWS,
        };
    }

    /** The FlipFaces desktop app adds "FlipFacesDesktop/<version>" to its User-Agent. */
    public static function inDesktopApp(string $userAgent): bool
    {
        return str_contains($userAgent, 'FlipFacesDesktop/') || str_contains($userAgent, 'ZaraFaceDesktop/');
    }

    public static function current(?Request $request = null): string
    {
        return self::platform((string) ($request ?? request())->userAgent());
    }

    /** "flipfaces.com", for "Open flipfaces.com on your PC". */
    public static function siteHost(?Request $request = null): string
    {
        return preg_replace('/^www\./', '', ($request ?? request())->getHost());
    }
}
