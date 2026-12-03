"""Open a real Gateway DAP adapter with pyOCD; issue INFO only, without target IO."""
import argparse
import json

from pyocd_probe import TcpInterface, register


def verify(identity, port):
    import pyocd
    from pyocd.probe.pydapaccess.dap_access_api import DAPAccessIntf
    from pyocd.probe.pydapaccess.dap_access_cmsis_dap import DAPAccessCMSISDAP

    if pyocd.__version__ != "0.46.1":
        raise RuntimeError("Use the validated pyOCD 0.46.1 environment")
    interface = TcpInterface(identity, port)
    plugin = register({identity: port})
    assert plugin.get_probe_with_id(identity).unique_id == identity
    access = DAPAccessCMSISDAP(identity, interface=interface)
    try:
        access.open()
        packet_size = access.identify(DAPAccessIntf.ID.MAX_PACKET_SIZE)
        assert packet_size == 1024, "Unexpected C5 DAP packet size"
        assert interface.get_packet_count() == 1, "Only one in-flight packet is supported"
        capabilities = access.identify(DAPAccessIntf.ID.CAPABILITIES)
        assert isinstance(capabilities, int) and capabilities & 1, "SWD capability missing"
        return {"pyocd": pyocd.__version__, "identity": identity,
                "protocolVersion": list(access.protocol_version), "packetSize": packet_size,
                "capabilities": capabilities, "targetIo": False}
    finally:
        access.close()
        interface.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--identity", required=True)
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()
    print(json.dumps(verify(args.identity, args.port)))


if __name__ == "__main__":
    main()
