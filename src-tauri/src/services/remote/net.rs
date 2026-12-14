//! Which address a phone can reach this computer at, and who may connect.

use std::net::{IpAddr, Ipv4Addr};

/// Tailscale's range (shared address space, 100.64.0.0/10).
pub fn is_tailscale(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 100 && (64..128).contains(&b)
}

/// The home network, Tailscale or this computer itself. Anyone else is
/// hung up on without an answer.
pub fn is_local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local() || is_tailscale(v4),
        IpAddr::V6(v6) => v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| is_local(v4.into())),
    }
}

/// This computer's addresses, the likeliest first: Wi-Fi and cable, then
/// Tailscale. Asking for "the default route" instead would name the virtual
/// adapter of a VPN or proxy, which the phone can't reach.
#[cfg(windows)]
pub fn addresses() -> Vec<Ipv4Addr> {
    use windows_sys::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::*;
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};

    let flags = GAA_FLAG_INCLUDE_GATEWAYS
        | GAA_FLAG_SKIP_ANYCAST
        | GAA_FLAG_SKIP_MULTICAST
        | GAA_FLAG_SKIP_DNS_SERVER;
    let mut size = 16 * 1024u32;
    // u64 so the structures inside are aligned.
    let mut buf: Vec<u64> = Vec::new();
    let mut ok = false;
    for _ in 0..3 {
        buf.resize((size as usize).div_ceil(8), 0);
        let r = unsafe {
            GetAdaptersAddresses(AF_INET as u32, flags, std::ptr::null(), buf.as_mut_ptr().cast(), &mut size)
        };
        if r == NO_ERROR {
            ok = true;
            break;
        }
        if r != ERROR_BUFFER_OVERFLOW {
            break;
        }
    }
    if !ok {
        return Vec::new();
    }

    let (mut lan, mut tail) = (Vec::new(), Vec::new());
    let mut p = buf.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
    // SAFETY: the list was just filled in by the system and lives in `buf`.
    while let Some(a) = unsafe { p.as_ref() } {
        p = a.Next;
        if a.OperStatus != IfOperStatusUp {
            continue;
        }
        let physical = matches!(a.IfType, IF_TYPE_ETHERNET_CSMACD | IF_TYPE_IEEE80211);
        let routed = !a.FirstGatewayAddress.is_null();
        let mut u = a.FirstUnicastAddress;
        while let Some(addr) = unsafe { u.as_ref() } {
            u = addr.Next;
            let sa = addr.Address.lpSockaddr;
            if sa.is_null() || unsafe { (*sa).sa_family } != AF_INET {
                continue;
            }
            let raw = unsafe { (*sa.cast::<SOCKADDR_IN>()).sin_addr.S_un.S_addr };
            let ip = Ipv4Addr::from(raw.to_ne_bytes());
            if is_tailscale(ip) {
                tail.push(ip);
            } else if physical && routed && ip.is_private() {
                lan.push(ip);
            }
        }
    }
    lan.extend(tail);
    lan
}

#[cfg(not(windows))]
pub fn addresses() -> Vec<Ipv4Addr> {
    // No packet is sent: connecting a UDP socket only picks the route.
    std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| s.connect("192.0.2.1:9").and_then(|()| s.local_addr()))
        .ok()
        .and_then(|a| match a.ip() {
            IpAddr::V4(v4) if is_local(v4.into()) && !v4.is_loopback() => Some(v4),
            _ => None,
        })
        .into_iter()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_home_network_gets_in() {
        for ip in [
            "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.20", "169.254.3.4", "100.101.1.1", "::1",
            "::ffff:192.168.1.2",
        ] {
            assert!(is_local(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["8.8.8.8", "172.32.0.1", "100.128.0.1", "198.18.0.1", "2001:db8::1", "::ffff:8.8.8.8"] {
            assert!(!is_local(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn own_addresses_are_reachable_ones() {
        for ip in addresses() {
            assert!(is_local(ip.into()) && !ip.is_loopback());
        }
    }
}
