package main

import (
	"context"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Permit public unicast only. Reject special-use, test, local, transition
// and provider service addresses, including their IPv4-mapped variants.
var excluded = func() []netip.Prefix {
	var result []netip.Prefix
	for _, block := range []string{
		"0.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "168.63.129.16/32",
		"192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.31.196.0/24",
		"192.52.193.0/24", "192.175.48.0/24", "198.18.0.0/15", "198.51.100.0/24",
		"203.0.113.0/24", "240.0.0.0/4", "2001::/23", "2001:db8::/32", "2002::/16",
		"2620:4f:8000::/48", "3fff::/20",
	} {
		result = append(result, netip.MustParsePrefix(block))
	}
	return result
}()
var publicV6 = netip.MustParsePrefix("2000::/3")

func public(addr netip.Addr) bool {
	if addr.Zone() != "" {
		return false
	}
	addr = addr.Unmap()
	if !addr.IsGlobalUnicast() || addr.IsPrivate() || (addr.Is6() && !publicV6.Contains(addr)) {
		return false
	}
	for _, prefix := range excluded {
		if prefix.Contains(addr) {
			return false
		}
	}
	return true
}

func validURL(u *url.URL) bool {
	if u == nil || (u.Scheme != "http" && u.Scheme != "https") || u.Opaque != "" || u.User != nil || u.Fragment != "" || u.Hostname() == "" || strings.ContainsAny(u.Host, "%\\") {
		return false
	}
	if port := u.Port(); port != "" {
		if p, err := strconv.Atoi(port); err != nil || p < 1 || p > 65535 {
			return false
		}
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if addr, err := netip.ParseAddr(host); err == nil {
		return public(addr)
	}
	if !strings.Contains(host, ".") || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".internal") || strings.HasSuffix(host, ".home.arpa") || strings.ContainsAny(host, ":[]") {
		return false
	}
	return true
}

type lookupFunc func(context.Context, string, string) ([]netip.Addr, error)
type dialFunc func(context.Context, string, string) (net.Conn, error)

// Resolve at the point of connection. Never re-resolve a validated name or
// let an environment proxy, HTTP CONNECT or a redirect select the peer.
func guardedDial(lookup lookupFunc, dial dialFunc) dialFunc {
	return checkedDial(lookup, dial, false)
}

var fakeNetwork = netip.MustParsePrefix("198.18.0.0/15")

// Optional exact DNS name supplied at build time for installations using a
// Fake-IP DNS gateway. Do not put personal provider configuration in source.
var proxyProvider string

// Only the configured provider and its HTTPS CDN use the router's Fake-IP pool.
// Never permit literal fake addresses, arbitrary names, HTTP, or private peers.
func fakeCDN(host, port string, ip netip.Addr, tls bool) bool {
	host = strings.ToLower(host)
	return tls && port == "443" && fakeNetwork.Contains(ip) &&
		((proxyProvider != "" && host == proxyProvider) || strings.HasSuffix(host, ".kuwo.cn"))
}

func checkedDial(lookup lookupFunc, dial dialFunc, tls bool) dialFunc {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, denied
		}
		ips, err := lookup(ctx, "ip", host)
		if err != nil || len(ips) == 0 {
			return nil, denied
		}
		for _, ip := range ips {
			if !public(ip) && !fakeCDN(host, port, ip, tls) {
				return nil, denied
			}
		}
		for _, ip := range ips {
			if ctx.Err() != nil {
				break
			}
			conn, err := dial(ctx, "tcp", net.JoinHostPort(ip.Unmap().String(), port))
			if err == nil {
				return conn, nil
			}
		}
		return nil, denied
	}
}

func checkRedirect(r *http.Request, via []*http.Request) error {
	if r.URL.Scheme == "http" && strings.HasSuffix(strings.ToLower(r.URL.Hostname()), ".kuwo.cn") &&
		(r.URL.Port() == "" || r.URL.Port() == "80") {
		r.URL.Scheme = "https"
		r.URL.Host = r.URL.Hostname()
		r.Host = r.URL.Host
	}
	if len(via) > 3 || !validURL(r.URL) || (len(via) > 0 && via[len(via)-1].URL.Scheme == "https" && r.URL.Scheme != "https") {
		return denied
	}
	r.Header.Del("Referer")
	r.Header.Del("Authorization")
	r.Header.Del("Cookie")
	return nil
}

var rejectedAudio = errors.New("invalid audio response")

func fetch(ctx context.Context, source string, dest io.Writer) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, source, nil)
	if err != nil || !validURL(req.URL) {
		return denied
	}
	tr := &http.Transport{
		Proxy: nil, DisableCompression: true, DisableKeepAlives: true, MaxResponseHeaderBytes: 32768,
		TLSHandshakeTimeout: 3 * time.Second, ResponseHeaderTimeout: 4 * time.Second,
		DialContext: checkedDial(net.DefaultResolver.LookupNetIP, (&net.Dialer{Timeout: 2 * time.Second}).DialContext, req.URL.Scheme == "https"),
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr, CheckRedirect: checkRedirect}
	res, err := client.Do(req)
	if err != nil {
		return denied
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusOK {
		if res.ContentLength > maxDownload {
			return rejectedAudio
		}
		if err := copyResponse(dest, res); err != nil {
			if errors.Is(err, io.ErrUnexpectedEOF) {
				return denied
			}
			return rejectedAudio
		}
		return nil
	}
	return denied
}

func copyResponse(dest io.Writer, res *http.Response) error {
	if res.StatusCode != http.StatusOK || res.ContentLength < 128 || res.ContentLength > maxDownload || len(res.TransferEncoding) > 0 || res.Header.Get("Content-Encoding") != "" || res.Header.Get("Content-Range") != "" {
		return denied
	}
	for key := range res.Header {
		if strings.HasPrefix(strings.ToLower(key), "icy-") {
			return denied
		}
	}
	m, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	switch m {
	case "", "application/octet-stream", "binary/octet-stream", "application/ogg", "video/mp4", "audio/mpeg", "audio/mp3", "audio/x-mp3", "audio/mpeg3", "audio/flac", "audio/x-flac", "audio/mp4", "audio/x-m4a", "audio/m4a", "audio/aac", "audio/aacp", "audio/ogg", "audio/opus", "audio/wav", "audio/x-wav":
	default:
		return denied
	}
	n, err := io.Copy(dest, io.LimitReader(res.Body, res.ContentLength+1))
	if err != nil || n != res.ContentLength {
		return io.ErrUnexpectedEOF
	}
	return nil
}
