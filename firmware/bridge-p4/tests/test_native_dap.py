import contextlib
from copy import deepcopy
import io
import itertools
import json
import pathlib
import struct
import subprocess
import sys
import unittest
import zlib
from unittest.mock import Mock, call, patch

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import hil
import hil_native_pyocd as pyocd_check
import native_dap as dap


AP, STA = "c5-0123456789ab", "c5-123456789abc"
LEASE = 0xF123456789ABCDEF
GRANT = struct.pack("<QI", LEASE, 60000)
ARGS = ["native_dap.py", "--port", "COM42", "--ap-id", AP, "--sta-id", STA, "--seconds", "31"]
PYOCD_ARGS = [*ARGS[:-2], "--pyocd-python", sys.executable]
SAMPLE_ARGS = [*ARGS[:-2], "--dap-samples", "101"]
F405_ARGS = [*ARGS, "--swd-f405"]
FULL_ARGS = [*PYOCD_ARGS, "--swd-f405"]
F405_STA = {"info": {"allowedPins": 0x303}}
F405_LEASED = {"info": {"allowedPins": 0x303, "leaseActive": True}}
F405_PINS = struct.pack("<BBHI4b", 1, 2, 0, 1_000_000, 9, 8, -1, -1)
SERIAL = "102030ABCDEF"
REPORT = {"pyocd": "0.46.1", "serial": SERIAL, "interface": 2, "out": 3, "in": 131,
          "packetCount": 1, "packetSize": 512, "protocolVersion": [2, 1, 2], "capabilities": 49,
          "vendor": "TetherBench", "product": "C5 wireless CMSIS-DAP", "targetIo": False}
MATRIX = json.loads((ROOT.parents[1] / "contracts/test-vectors/hil-preflight.json").read_text())


def snapshot(peer, case=None):
    case = case or {}
    baseline = MATRIX["baseline"]
    wifi = dict(ip="192.168.4.2", channel=6, rssi=-42, phy=6, ap=not peer, he20=True if peer else None)
    wifi.update(case.get("wifi", {}))
    for field in case.get("wifiOmit", []):
        wifi.pop(field)
    info = dict(baseline["info"], id=STA if peer else AP, protocol=1, version="test", idf="test",
                capabilities=["cmsis-dap-swd"], board="esp32c5-n4", maxPayload=4096, dapPacket=1024,
                freeHeap=4096, minHeap=2048, allowedPins=7, wifi=wifi)
    info.update(case.get("info", {}))
    maps = [dict(record) for record in baseline["pinMaps"]]
    for change in case.get("pinChanges", []):
        maps[change["index"]].update(change["values"])
    config = b"".join(struct.pack("<BBHI4b", item["protocol"], item["count"], item["reserved"], item["hz"], *item["pins"])
                      for item in maps[:case.get("pinMapCount", 4)])
    ota = {**baseline["ota"], **case.get("ota", {})}
    status = struct.pack("<QIIIII", int(ota["jobId"]), ota["phase"], ota["received"], ota["checkpoint"],
                         ota["total"], ota["pendingBoot"])
    return [json.dumps(info).encode(), config, status]


def reply(op, sequence, status=0):
    body = struct.pack("<BBHHB23x", 1, op, sequence, 1, status)
    return body + struct.pack("<H", dap.crc16(body))


def pyocd_modules(v2, access):
    api = "pyocd.probe.pydapaccess."
    return {"pyocd": Mock(__version__="0.46.1"), api + "dap_access_api": Mock(),
            api + "dap_access_cmsis_dap": Mock(DAPAccessCMSISDAP=access),
            api + "interface.pyusb_v2_backend": Mock(PyUSBv2=v2)}


def usb_target():
    with patch.object(sys, "path", [str(ROOT.parent / "probe-c5/tools"), *sys.path]):
        from test_hil_swd import FullDapInterface
    interface = FullDapInterface()
    interface.responses_by_request = {
        **interface.responses_by_request,
        b"\x00\xff": b"\x00\x02\x00\x02",
        b"\x7f\x03\x00\xff\x01\x00\x00\x09\x01\x00": b"\x7f\x03\x00\x02\x00\x02\x01\x00\x09\x00",
    }
    interface.serial_number, interface.vid, interface.pid = SERIAL, 0x303A, 0x4021
    interface.dev = Mock(serial_number=SERIAL, idVendor=interface.vid, idProduct=interface.pid)
    interface.intf_number, interface.ep_swo = 2, None
    interface.ep_out = Mock(wMaxPacketSize=512, bEndpointAddress=3)
    interface.ep_in = Mock(wMaxPacketSize=512, bEndpointAddress=131)
    return interface


class NativeDapTests(unittest.TestCase):
    def test_only_explicit_composite_port_can_open(self):
        serial = Mock()
        with patch.dict(sys.modules, {"serial": serial, "serial.tools": serial.tools}):
            for pid in (0x1001, 0x4001, None, 0x4021):
                serial.tools.list_ports.comports.return_value = [Mock(device="COM42", vid=0x303A, pid=pid)]
                if pid != 0x4021:
                    with self.assertRaises(ValueError):
                        hil.Bridge("COM42", native=True)
                    serial.Serial.assert_not_called()
                else:
                    bridge = hil.Bridge("COM42", native=True)
                    self.assertTrue(bridge.port.exclusive)
                    self.assertTrue(bridge.port.dtr)
                    bridge.close()
                    self.assertFalse(bridge.port.dtr)
                    serial.Serial.return_value.open.assert_called_once()

    def test_preflight_uses_shared_matrix_and_rejects_wrong_identity_and_role(self):
        cases = MATRIX["cases"] + [{"info": {"id": AP}}, {"wifi": {"ap": True}},
                                   {"info": {"protocol": True}}, {"info": {"capabilities": []}}]
        for case in cases:
            with self.subTest(case=case):
                ap_case = case.get("accept") and case.get("wifi", {}).get("ap")
                bridge = Mock()
                bridge.ping.return_value = {"channel": 6}
                bridge.rpc.side_effect = snapshot(False, case if ap_case else None) + snapshot(True, None if ap_case else case)
                if case.get("accept"):
                    dap.preflight(bridge, AP, STA)
                else:
                    with self.assertRaises(ValueError):
                        dap.preflight(bridge, AP, STA)
                self.assertTrue(all(c.args[0] in (1, 6, 36) for c in bridge.rpc.call_args_list))

    def test_preflight_checks_both_wifi_channels_and_assigned_addresses_before_lease(self):
        for peer in (False, True):
            for wifi in ({"channel": 0}, {"channel": 36}, {"ip": "0.0.0.0"}):
                with self.subTest(peer=peer, wifi=wifi):
                    bridge = Mock()
                    bridge.ping.return_value = {"channel": 6}
                    change = {"wifi": wifi}
                    bridge.rpc.side_effect = snapshot(False, None if peer else change) + snapshot(True, change if peer else None)
                    expected = 'PING channel 6, got 36' if wifi.get('channel') == 36 else '.'
                    with self.assertRaisesRegex(ValueError, expected):
                        dap.preflight(bridge, AP, STA)
                    self.assertEqual(bridge.rpc.call_args_list[-1], call(1, peer=peer))

    def test_acquire_uses_peer_route_and_validates_correlated_response(self):
        for reply_op in (2, 1):
            bridge = hil.Bridge.__new__(hil.Bridge)
            response = hil.TBC5_HEADER.pack(b"TBC5", 1, reply_op, 0x8000, 7, 12, 0) + GRANT
            bridge.exchange = Mock(side_effect=[dict(total=28, offset=28, data=b""),
                                                dict(total=36, offset=0, data=response),
                                                dict(total=0, offset=0, data=b"")])
            payload = struct.pack("<I", 60000)
            with patch("hil.secrets.randbits", side_effect=[7, 9]):
                if reply_op == 2:
                    self.assertEqual(bridge.rpc(2, payload, peer=True), GRANT)
                else:
                    with self.assertRaises(ValueError):
                        bridge.rpc(2, payload, peer=True)
            request = hil.TBC5_HEADER.pack(b"TBC5", 1, 2, 0, 7, 4, 0) + payload
            calls = [call(3, 9, 28, 0, request), call(4, 9, offset=0)]
            if reply_op == 2:
                calls.append(call(5, 9))
            self.assertEqual(bridge.exchange.call_args_list, calls)

    def test_fragmented_cdc_control_deadline_and_crc(self):
        bridge = hil.Bridge.__new__(hil.Bridge)
        bridge.port = Mock()
        bridge.port.write.return_value = 32
        bridge.timeout = 8
        ack = reply(4, 7)
        bridge.port.read.side_effect = [ack[:19], ack[19:]]
        dap.control(bridge, 4, 7, LEASE)
        self.assertEqual(bridge.port.read.call_args_list, [call(32), call(13)])
        bridge.port.read.side_effect = [ack[:-1] + bytes([ack[-1] ^ 1])]
        with self.assertRaises(ValueError):
            dap.control(bridge, 4, 7, LEASE)
        bridge.port.read.side_effect = [ack]
        with patch("hil.time.monotonic", side_effect=[0, 1, 8]), self.assertRaises(TimeoutError):
            dap.control(bridge, 4, 7, LEASE)
        self.assertEqual(bridge.port.write.call_count, 3)

    def test_pins_rpc_carries_sta_lease_and_requires_exact_echo(self):
        bridge = hil.Bridge.__new__(hil.Bridge)
        for echoed in (0, LEASE ^ 1, LEASE):
            response = hil.TBC5_HEADER.pack(b"TBC5", 1, 5, hil.RESPONSE, 7, 0, echoed)
            bridge.exchange = Mock(side_effect=[dict(total=36, offset=36, data=b""),
                                                dict(total=24, offset=0, data=response),
                                                dict(total=0, offset=0, data=b"")])
            with patch("hil.secrets.randbits", side_effect=[7, 9]):
                if echoed == LEASE:
                    self.assertEqual(bridge.rpc(5, F405_PINS, peer=True, lease=LEASE), b"")
                else:
                    with self.assertRaisesRegex(ValueError, "TBC5 response"):
                        bridge.rpc(5, F405_PINS, peer=True, lease=LEASE)
            request = hil.TBC5_HEADER.pack(b"TBC5", 1, 5, 0, 7, 12, LEASE) + F405_PINS
            expected = [call(3, 9, 36, 0, request), call(4, 9, offset=0)]
            if echoed == LEASE:
                expected.append(call(5, 9))
            self.assertEqual(bridge.exchange.call_args_list, expected)

    def test_rejects_invalid_session_arguments_before_open(self):
        with patch.object(dap, "Bridge") as factory, contextlib.redirect_stderr(io.StringIO()):
            for option, value in (("--seconds", "0"), ("--seconds", "3601"), ("--ap-id", STA), ("--sta-id", "other"),
                                  ("--pyocd-python", sys.executable)):
                with patch("sys.argv", [*ARGS, option, value]), self.assertRaises(SystemExit):
                    dap.main()
            for argv in ([*FULL_ARGS, "--seconds", "30"], [*PYOCD_ARGS, "--swd"], [*ARGS, "--swd"],
                         [*SAMPLE_ARGS, "--swd-f405"], [*SAMPLE_ARGS, "--seconds", "30"],
                         [*SAMPLE_ARGS, "--pyocd-python", sys.executable],
                         [*SAMPLE_ARGS[:-1], "99"], [*SAMPLE_ARGS[:-1], "6001"]):
                with patch("sys.argv", argv), self.assertRaises(SystemExit):
                    dap.main()
            factory.assert_not_called()

    def test_pyocd_environment_rejected_before_cdc_or_swd_setup(self):
        with patch.object(dap, "Bridge") as factory, contextlib.redirect_stderr(io.StringIO()):
            with patch("sys.argv", [*ARGS[:-2], "--pyocd-python", str(ROOT / "README.md"), "--swd-f405"]), \
                    self.assertRaises(SystemExit) as error:
                dap.main()
            self.assertEqual(error.exception.code, 2)
            for failure in (subprocess.CalledProcessError(1, "python"), subprocess.TimeoutExpired("python", 10),
                            Mock(stdout=b"0.45.0")):
                with patch("sys.argv", FULL_ARGS), patch.object(subprocess, "run", side_effect=[failure]), \
                        self.assertRaises(SystemExit) as error:
                    dap.main()
                self.assertEqual(error.exception.code, 2)
            factory.assert_not_called()

    def run_cli(self, responses, grant=GRANT, *, argv=ARGS, serial=None, sta_case=None, setup=(), final_channel=6,
                monotonic=None, extra_pings=()):
        bridge = Mock(serial_number=serial)
        bridge.ping.side_effect = [{"channel": c} for c in (6, final_channel, *extra_pings)]
        snapshots = snapshot(False) + snapshot(True, sta_case)
        bridge.rpc.side_effect = snapshots + [grant, *setup] + snapshots
        bridge.exchange_wire.side_effect = responses
        output = io.StringIO()
        errors = io.StringIO() if "--dap-samples" in argv else output
        with patch.object(dap, "check_pyocd_python") as check_python, \
                patch.object(dap, "Bridge", return_value=bridge) as factory, patch.object(dap, "time") as clock, \
                patch("sys.argv", argv), patch("native_dap.secrets.randbelow", return_value=65534), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            clock.monotonic.side_effect = monotonic or [0, 0, 12, 12, 24, 24, 31]
            result = dap.main()
        if "--pyocd-python" in argv:
            check_python.assert_called_once_with(pathlib.Path(sys.executable))
        else:
            check_python.assert_not_called()
        factory.assert_called_once_with("COM42", native=True)
        bridge.close.assert_called_once()
        self.assertNotIn(str(LEASE), output.getvalue())
        self.assertNotIn(hex(LEASE)[2:], output.getvalue().lower())
        self.output = output.getvalue()
        self.errors = errors.getvalue()
        return result, bridge, clock

    def run_samples(self, *, count=101, step=1/16, failure=None, final_channel=6):
        interface = usb_target()
        interface.open, interface.close = Mock(), Mock()
        interface.write = Mock(side_effect=TimeoutError() if failure == "Bulk write" else None)
        replies = [b"\x00\x02\x00\x02", b"\x00\x01\x01", b"\x00\x02\x31\x00",
                   b"\x00\x0cTetherBench\0", b"\x00\x16C5 wireless CMSIS-DAP\0"]
        interface.read = Mock(side_effect=itertools.cycle(replies))
        if failure == "Bulk read":
            interface.read.side_effect = Exception("pyOCD read thread stopped")
        if failure == "mismatch":
            interface.read.side_effect = [replies[0], replies[1] + b"\0"]
        if failure == "endpoint":
            interface.ep_in.bEndpointAddress = 0x84
        v2, access = Mock(), Mock()
        v2.get_all_connected_interfaces.return_value = [interface]
        controls = []

        def respond(frame):
            if frame.startswith(b"TBLK"):
                self.assertEqual(frame, hil.encode_frame(1, 65535))
                wire = bytearray(frame)
                struct.pack_into("<H", wire, 6, 0x8000 if failure == "CDC BUSY" else 0x8002)
                struct.pack_into("<I", wire, 1020, zlib.crc32(wire[:1020]))
                return wire
            op, seq = struct.unpack_from("<BH", frame, 1)
            controls.append((op, seq))
            if (op == 5 and failure == "KEEP") or (op == 6 and failure == "CLOSE"):
                raise TimeoutError("CDC timeout")
            return reply(op, seq)

        with patch.dict(sys.modules, pyocd_modules(v2, access)):
            clock = [0, 0, 0.1, 0.2, 600] if failure == "600 s limit" else itertools.count(0, step)
            status, bridge, _ = self.run_cli(respond, argv=[*SAMPLE_ARGS[:-1], str(count)], serial=SERIAL,
                                             monotonic=clock, final_channel=final_channel)
        interface.close.assert_called_once()
        access.assert_not_called()
        self.assertEqual(status, int(bool(failure) or final_channel != 6))
        if status:
            self.assertEqual(self.output, "")
        return interface, bridge, controls

    def test_info_samples_match_history_without_extra_queries_and_measure_keep_separately(self):
        interface, bridge, controls = self.run_samples()
        self.assertEqual(controls, [(4, 65535), (5, 1), (6, 2)])
        self.assertEqual(bridge.ping.call_count, 2)
        report = json.loads(self.output)
        self.assertIn("100/101", self.errors)
        self.assertIn("101/101", self.errors)
        self.assertTrue(report["closeAndIdle"] and report["cdcBusyWhileBound"])
        self.assertFalse(report["targetIo"])
        self.assertEqual(report["channel"], 6)
        self.assertEqual(report["padded512"], 50)
        self.assertIsNone(report["within210s"])
        self.assertEqual(report["keepAfterSamples"], [60])
        self.assertEqual(report["keepMs"], [62.5])
        self.assertEqual(report["writeMs"], [62.5] * 101)
        self.assertEqual(report["readMs"], [62.5] * 101)
        self.assertEqual(report["samplesMs"], [125] * 101)
        self.assertEqual(report["latencyMs"], dict.fromkeys(["50", "95", "99", "100"], 125))
        keys = [255, 254, 240, 1, 2]
        self.assertEqual(interface.write.call_args_list,
                         [call(bytes([0, keys[i % 5]]) + bytes(510 if i % 2 else 0)) for i in range(101)])

    def test_history_limit_is_reported_independently_of_completion(self):
        for step, within in ((1/128, True), (1/64, False)):
            self.run_samples(count=6000, step=step)
            self.assertIs(json.loads(self.output)["within210s"], within)

    def test_unknown_sample_stops_without_replay_close_or_postflight(self):
        for error, writes in (("endpoint", 0), ("CDC BUSY", 0), ("Bulk write", 1), ("Bulk read", 1),
                              ("600 s limit", 1), ("mismatch", 2), ("KEEP", 60), ("CLOSE", 101)):
            with self.subTest(error=error):
                interface, bridge, controls = self.run_samples(failure=error)
                self.assertEqual(interface.write.call_count, writes)
                self.assertEqual(bridge.ping.call_count, 1)
                self.assertEqual(bridge.rpc.call_count, 6 if error == "endpoint" else 7)
                self.assertEqual(sum(op == 6 for op, _ in controls), int(error == "CLOSE"))
                self.assertIn("Bulk read" if error == "mismatch" else error, self.errors)
        self.run_samples(final_channel=36)
        self.assertIn("channel", self.errors)

    def test_f405_uses_leased_sta_only_and_checks_config_before_open(self):
        controls = [reply(4, 65535), reply(5, 1), reply(5, 2), reply(6, 3)]
        config = F405_PINS + snapshot(True)[1][12:]
        setup = [*snapshot(True, F405_LEASED), b"", config]
        result, bridge, _ = self.run_cli(controls, argv=F405_ARGS, sta_case=F405_STA, setup=setup)
        self.assertEqual(result, 0)
        checks = [call(op, peer=peer) for peer in (False, True) for op in (1, 6, 36)]
        self.assertEqual(bridge.rpc.call_args_list, [*checks, call(2, struct.pack("<I", 60000), peer=True),
                         *checks[3:], call(5, F405_PINS, peer=True, lease=LEASE), call(6, peer=True), *checks])
        self.assertEqual([c.args[0][1] for c in bridge.exchange_wire.call_args_list], [4, 5, 5, 6])
        self.assertEqual(bridge.ping.call_count, 2)

    def test_f405_rejects_missing_pins_and_changed_sta_before_mapping(self):
        for mask in (1 << 8, 1 << 9):
            result, bridge, _ = self.run_cli([], argv=F405_ARGS, sta_case={"info": {"allowedPins": mask}})
            self.assertEqual(result, 1)
            self.assertEqual([c.args[0] for c in bridge.rpc.call_args_list], [1, 6, 36, 1])
        for change in ({"id": AP}, {"allowedPins": 0}, {"leaseActive": False}, {"bandStage": 1}):
            leased = {"info": {**F405_LEASED["info"], **change}}
            result, bridge, _ = self.run_cli([], argv=F405_ARGS, sta_case=F405_STA, setup=snapshot(True, leased))
            self.assertEqual(result, 1)
            self.assertEqual(bridge.rpc.call_count, 8)
            bridge.exchange_wire.assert_not_called()

    def test_f405_uncertain_setup_stops_without_replay_or_open(self):
        extra_map = F405_PINS + bytes(36)
        for failure in ([TimeoutError()], [b"unexpected"], [b"", TimeoutError()], [b"", dap.EMPTY_CONFIG],
                        [b"", F405_PINS], [b"", extra_map]):
            setup = [*snapshot(True, F405_LEASED), *failure]
            result, bridge, _ = self.run_cli([], argv=F405_ARGS, sta_case=F405_STA, setup=setup)
            self.assertEqual(result, 1)
            self.assertEqual(bridge.rpc.call_count, 7 + len(setup))
            bridge.exchange_wire.assert_not_called()

    def test_f405_leased_sta_must_still_match_ping_before_pins(self):
        for wifi in ({"channel": 36}, {"ip": "0.0.0.0"}):
            leased = snapshot(True, {**F405_LEASED, "wifi": wifi})
            result, bridge, _ = self.run_cli([], argv=F405_ARGS, sta_case=F405_STA, setup=leased)
            self.assertEqual(result, 1)
            self.assertEqual(bridge.rpc.call_args_list[-1], call(1, peer=True))
            self.assertEqual(bridge.rpc.call_count, 8)
            bridge.exchange_wire.assert_not_called()
            self.assertIn("Wait 60 s", self.output)

    def test_close_rejects_changed_ping_channel_before_reporting_idle(self):
        controls = [reply(4, 65535), reply(5, 1), reply(5, 2), reply(6, 3)]
        result, bridge, _ = self.run_cli(controls, final_channel=36)
        self.assertEqual(result, 1)
        self.assertIn("channel", self.output)
        self.assertNotIn("STA lease released", self.output)
        self.assertEqual(bridge.rpc.call_count, 7)
        self.assertEqual(bridge.exchange_wire.call_count, 4)

    def test_pyocd_requires_cdc_serial_before_preflight(self):
        for serial in (None, "COM42", "102030ABCDXX"):
            with patch.object(subprocess, "run") as run:
                result, bridge, _ = self.run_cli([], argv=PYOCD_ARGS, serial=serial)
                self.assertEqual(result, 1)
                bridge.ping.assert_not_called()
                bridge.rpc.assert_not_called()
                run.assert_not_called()

    def test_pyocd_uses_same_serial_then_releases_and_rechecks(self):
        with patch.object(subprocess, "run", return_value=Mock(stdout=json.dumps(REPORT))) as run:
            result, bridge, clock = self.run_cli([reply(4, 65535), reply(6, 1)], argv=PYOCD_ARGS, serial=SERIAL)
            self.assertEqual(result, 0)
            run.assert_called_once_with([pathlib.Path(sys.executable), "-B", ROOT / "tools/hil_native_pyocd.py",
                                         "--serial", SERIAL], timeout=30, check=True, stdout=subprocess.PIPE)
            clock.sleep.assert_not_called()
            self.assertEqual(bridge.ping.call_count, 2)
            self.assertEqual([item.args[0][1] for item in bridge.exchange_wire.call_args_list], [4, 6])

    def test_pyocd_failure_stops_without_close_or_probe(self):
        for response in (subprocess.TimeoutExpired("python", 30), subprocess.CalledProcessError(1, "python"),
                         Mock(stdout=b""), Mock(stdout=json.dumps({**REPORT, "serial": "010203040506"}))):
            with patch.object(subprocess, "run", side_effect=[response]):
                result, bridge, _ = self.run_cli([reply(4, 65535)], argv=PYOCD_ARGS, serial=SERIAL)
                self.assertEqual(result, 1)
                bridge.exchange_wire.assert_called_once()
                self.assertEqual(bridge.rpc.call_count, 7)
                self.assertEqual(bridge.ping.call_count, 1)

    def test_pyocd_report_requires_integer_usb_and_protocol_fields(self):
        for changed in ({"packetCount": True}, {"packetSize": 512.0}, {"protocolVersion": [2, True, 2]},
                        {"protocolVersion": [2.0, 1, 2]}, {"capabilities": 49.0}, {"targetIo": 0}):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                pyocd_check.check_result({**REPORT, **changed}, SERIAL)

    def run_native_probe(self, interface):
        v2, access = Mock(), Mock()
        v2.get_all_connected_interfaces.return_value = [interface]
        access.return_value.protocol_version = [2, 1, 2]
        access.return_value.identify.side_effect = [1, 512, 49, "TetherBench", "C5 wireless CMSIS-DAP"]
        with patch.dict(sys.modules, pyocd_modules(v2, access)):
            try:
                return pyocd_check.verify(SERIAL, swd_sta_id=STA)
            finally:
                access.assert_called_once_with(SERIAL, interface=interface)
                access.return_value.close.assert_called_once()
                self.assertFalse(interface.closed, "pyOCD owns the already-open interface")

    def run_native_cli(self, report, *, returncode=0, release=True):
        setup = [*snapshot(True, F405_LEASED), b"", F405_PINS + dap.EMPTY_CONFIG[12:]]
        controls = [reply(4, 65535)]
        if release:
            controls.append(reply(6, 1))
        with patch.object(subprocess, "run", return_value=Mock(stdout=json.dumps(report), returncode=returncode)) as run:
            result, bridge, _ = self.run_cli(controls, argv=FULL_ARGS, serial=SERIAL, sta_case=F405_STA, setup=setup)
        run.assert_called_once_with([pathlib.Path(sys.executable), "-B", ROOT / "tools/hil_native_pyocd.py",
                                     "--serial", SERIAL, "--swd-f405", STA], timeout=30, check=False, stdout=subprocess.PIPE)
        self.assertIn(call(5, F405_PINS, peer=True, lease=LEASE), bridge.rpc.call_args_list)
        self.assertEqual([item.args[0][1] for item in bridge.exchange_wire.call_args_list], [4, 6] if release else [4])
        self.assertEqual(bridge.ping.call_count, 2 if release else 1)
        return result

    def test_native_f405_uses_all_16_commands_over_the_verified_bulk_interface(self):
        interface = usb_target()
        report = self.run_native_probe(interface)
        self.assertEqual(self.run_native_cli(report), 0)
        self.assertEqual(report["swd"]["dap"]["packetSize"], 512)
        self.assertEqual(report["swd"]["dbgMcu"]["deviceId"], "0x413")
        switch = bytes.fromhex("12 88 ff ff ff ff ff ff ff 9e e7 ff ff ff ff ff ff ff 00")
        self.assertEqual([req for req in interface.writes if req[0] == 0x12], [switch])
        self.assertLess(interface.writes.index(b"\x1d\x01\x88"), interface.writes.index(switch))
        self.assertLess(interface.writes.index(switch), interface.writes.index(b"\x05\x00\x01\x02"))
        self.assertEqual({req[0] for req in interface.writes}, {0, 1, 2, 3, 4, 5, 6, 8, 9, 10, 16, 17, 18, 19, 29, 127})
        self.assertEqual(interface.writes[-1], b"\x03")
        self.assertEqual(self.run_native_cli(REPORT, release=False), 1)
        self.assertEqual(self.run_native_cli(report, returncode=1, release=False), 1)
        report["swd"]["fullDap"]["opcodesSent"].pop()
        self.assertEqual(self.run_native_cli(report, release=False), 1)

    def test_native_f405_releases_known_failure_and_stops_on_uncertain_result(self):
        interface = usb_target()
        interface.memory[0xE0042000] = 0
        report = self.run_native_probe(interface)
        self.assertEqual(report["swd"]["result"], "failed")
        self.assertEqual(interface.writes[-1], b"\x03")
        self.assertEqual(self.run_native_cli(report, returncode=1), 1)
        self.assertIn("DBGMCU does not identify", self.output)
        self.assertIn("STA lease released", self.output)
        for case, mutate in {
            "missing trace": lambda s: s.pop("trace"),
            "missing disconnect": lambda s: s["trace"].pop(),
            "rejected disconnect": lambda s: s["trace"][-1].update(response="03ff"),
            "malformed disconnect": lambda s: s.update(trace=[*s["trace"][:-1], None]),
            "wrong failure stage": lambda s: s.update(failedStage="SWD connect"),
            "inconsistent target": lambda s: s["dbgMcu"].update(deviceId="0x413"),
        }.items():
            with self.subTest(case=case):
                changed = deepcopy(report)
                mutate(changed["swd"])
                self.assertEqual(self.run_native_cli(changed, returncode=1, release=False), 1)
                self.assertNotIn("STA lease released", self.output)
                self.assertIn("Wait 60 s", self.output)
        interface = usb_target()
        interface.responses_by_request[b"\x7f\x03\x00\xff\x01\x00\x00\x09\x01\x00"] = bytes.fromhex("7f030002000401000900")
        report = self.run_native_probe(interface)
        self.assertFalse(report["swd"]["outcomeKnown"])
        self.assertEqual(interface.writes[-1][0], 0x7F)
        self.assertEqual(self.run_native_cli(report, returncode=1, release=False), 1)
        self.assertIn("Unknown F405 SWD outcome at DAP ExecuteCommands", self.output)

    def power_report(self, delay, ack_at):
        interface = usb_target()
        read = interface.read
        now = polls = 0

        def monotonic():
            nonlocal now
            now += 0.0001
            return now

        def delayed_ack():
            nonlocal now, polls
            if interface.writes[-1] == bytes.fromhex("05000106"):
                now += delay
                polls += 1
                if polls != ack_at:
                    return bytes.fromhex("05010100000000")
            return read()

        interface.read = delayed_ack
        with patch("hil_swd.time.monotonic", side_effect=monotonic):
            return self.run_native_probe(interface)

    def test_native_power_ack_deadline_is_checked_against_the_recorded_wait(self):
        for delay, polls, ack_at in ((4.9998, 3, 3), (0.7498, 20, 20), (0.7498, 20, None)):
            with self.subTest(polls=polls, ack_at=ack_at):
                report = self.power_report(delay, ack_at)
                swd = report["swd"]
                self.assertEqual(swd["error"], "DP power acknowledgement deadline expired")
                self.assertEqual(swd["powerStatus"], ["0x0"] * (polls - 1) + ["0xa0000000" if ack_at else "0x0"])
                self.assertLess(sum(row["elapsedMs"] for row in swd["trace"][-polls-1:-1]), 15000)
                self.assertGreaterEqual(swd["powerTimeoutMs"], 15000)
                self.assertEqual(swd["disconnect"], "acknowledged")
                self.assertEqual(self.run_native_cli(report, returncode=1), 1)
                swd["powerTimeoutMs"] = 14999
                self.assertEqual(self.run_native_cli(report, returncode=1, release=False), 1)

    def test_last_power_poll_within_deadline_distinguishes_ack_from_exhaustion(self):
        report = self.power_report(0.7495, 20)
        self.assertEqual(self.run_native_cli(report), 0)
        report = self.power_report(0.7495, None)
        self.assertEqual(report["swd"]["powerStatus"], ["0x0"] * 20)
        self.assertEqual(report["swd"]["error"], "DP debug/system power acknowledgement was not received")
        self.assertNotIn("powerTimeoutMs", report["swd"])
        self.assertEqual(self.run_native_cli(report, returncode=1), 1)

    def test_native_f405_report_requires_identity_and_matching_command_trace(self):
        original = self.run_native_probe(usb_target())
        pyocd_check.check_result(original, SERIAL, swd_sta_id=STA)
        switch = next(i for i, item in enumerate(original["swd"]["trace"]) if item["request"].startswith("12"))
        for case, mutate in {
            "missing DP": lambda s: s.pop("dpIdcode"),
            "missing DBGMCU": lambda s: s.pop("dbgMcu"),
            "missing UID": lambda s: s.pop("uid"),
            "wrong UID": lambda s: s.update(uid="00" * 12),
            "boolean count": lambda s: s["dap"].update(packetCount=True),
            "missing trace": lambda s: s.pop("trace"),
            "empty trace": lambda s: s["trace"].clear(),
            "missing disconnect": lambda s: s["trace"].pop(),
            "extra response": lambda s: s["trace"].append(s["trace"][-1]),
            "null response": lambda s: s["trace"][0].update(response=None),
            "invalid timing": lambda s: s["trace"][0].update(elapsedMs=False),
            "wrong SWJ": lambda s: s["trace"][switch].update(request="120100"),
            "late SWJ": lambda s: s["trace"].insert(switch + 1, s["trace"].pop(switch)),
            "wrong DP reply": lambda s: s["trace"][switch + 1].update(response="05010100000000"),
        }.items():
            report = deepcopy(original)
            mutate(report["swd"])
            with self.subTest(case=case), self.assertRaises(ValueError):
                pyocd_check.check_result(report, SERIAL, swd_sta_id=STA)
        original["swd"]["trace"].clear()
        self.assertEqual(self.run_native_cli(original, release=False), 1)

    def test_native_usb_device_error_sends_no_cleanup_or_replay(self):
        interface = usb_target()
        read = interface.read

        def fault():
            if interface.writes[-1][0] == 5:
                raise RuntimeError("USB reader stopped")
            return read()

        interface.read = fault
        with self.assertRaisesRegex(RuntimeError, "USB reader stopped"):
            self.run_native_probe(interface)
        self.assertEqual(interface.writes[-1], b"\x05\x00\x01\x02")
        self.assertEqual(sum(request[0] == 5 for request in interface.writes), 1)

    def test_pyocd_rejects_ambiguous_devices_and_releases_invalid_endpoints(self):
        v2, access = Mock(), Mock()
        matches = Mock(serial_number=SERIAL, vid=0x303A, pid=0x4021)
        other = Mock(serial_number=SERIAL, vid=0x303A, pid=0x4001)
        with patch.dict(sys.modules, pyocd_modules(v2, access)):
            for devices in ([], [other], [matches, other], [matches, matches]):
                v2.get_all_connected_interfaces.return_value = devices
                with self.assertRaises(RuntimeError):
                    pyocd_check.verify(SERIAL)
                access.assert_not_called()
            v2.get_all_connected_interfaces.return_value = [matches]
            matches.dev = Mock(idVendor=matches.vid, idProduct=matches.pid, serial_number=SERIAL)
            matches.ep_swo = None
            matches.ep_out.wMaxPacketSize = 64
            with self.assertRaises(ValueError):
                pyocd_check.verify(SERIAL)
            access.return_value.close.assert_called_once()

    def test_open_keep_close_and_verify_again(self):
        self.assertEqual(dap.crc16(b"123456789"), 0x4B37)
        controls = [(4, 65535), (5, 1), (5, 2), (6, 3)]
        result, bridge, clock = self.run_cli([reply(op, seq) for op, seq in controls])
        self.assertEqual(result, 0)
        self.assertEqual(clock.sleep.call_args_list, [call(12), call(12), call(7)])
        self.assertEqual(bridge.ping.call_count, 2)
        checks = [call(op, peer=peer) for peer in (False, True) for op in (1, 6, 36)]
        self.assertEqual(bridge.rpc.call_args_list, checks + [call(2, struct.pack("<I", 60000), peer=True)] + checks)
        self.assertEqual(bridge.exchange_wire.call_count, len(controls))
        for request, (op, seq) in zip(bridge.exchange_wire.call_args_list, controls):
            frame = request.args[0]
            self.assertEqual(frame[:30], struct.pack("<BBHHQ16x", 1, op, seq, 8, LEASE))
            self.assertEqual(frame[30:], struct.pack("<H", dap.crc16(frame[:30])))

    def test_bad_grant_never_opens_bulk(self):
        for grant in (GRANT[:-1], struct.pack("<QI", 0, 60000), struct.pack("<QI", LEASE, 59999)):
            result, bridge, _ = self.run_cli([], grant)
            self.assertEqual(result, 1)
            bridge.exchange_wire.assert_not_called()

    def test_scan_busy_open_releases_once_and_checks_both_devices(self):
        checks = [call(op, peer=peer) for peer in (False, True) for op in (1, 6, 36)]
        result, bridge, clock = self.run_cli([reply(0x7F, 65535, 7)], setup=[b""])
        self.assertEqual(result, 1)
        self.assertEqual(bridge.rpc.call_args_list[7:], [call(4, peer=True, lease=LEASE), *checks])
        self.assertEqual(bridge.ping.call_count, 2)
        self.assertEqual(bridge.exchange_wire.call_count, 1)
        clock.sleep.assert_not_called()
        self.assertIn("SCAN_BUSY", self.output)
        self.assertIn("STA lease released", self.output)
        self.assertNotIn("Wait 60 s", self.output)

    def test_scan_busy_rechecks_only_a_valid_off_channel_sta_after_release(self):
        away = snapshot(True, {"wifi": {"channel": 100}})[0]
        checks = [call(op, peer=peer) for peer in (False, True) for op in (1, 6, 36)]
        for second in ([], [*snapshot(False), away]):
            with self.subTest(persistent=bool(second)):
                result, bridge, _ = self.run_cli([reply(0x7F, 65535, 7)], extra_pings=(6,),
                                                 setup=[b"", *snapshot(False), away, *second])
                self.assertEqual(result, 1)
                self.assertEqual(bridge.exchange_wire.call_count, 1)
                self.assertEqual(bridge.ping.call_count, 3)
                self.assertEqual(bridge.rpc.call_args_list[7:], [call(4, peer=True, lease=LEASE),
                                 *checks[:4], *(checks[:4] if second else checks)])
                self.assertIn("PING channel 6, got 100", self.output)
                self.assertEqual("Both leases are idle" in self.output, not second)

    def test_scan_busy_stops_on_ap_mismatch_or_unconfirmed_sta_info(self):
        for invalid in ([snapshot(False, {"wifi": {"channel": 100}})[0]],
                        [*snapshot(False), TimeoutError()],
                        [*snapshot(False), snapshot(True, {"wifi": {"channel": 100, "he20": False}})[0]]):
            result, bridge, _ = self.run_cli([reply(0x7F, 65535, 7)], setup=[b"", *invalid])
            self.assertEqual(result, 1)
            self.assertEqual(bridge.ping.call_count, 2)
            self.assertEqual(bridge.rpc.call_count, 8 + len(invalid))
            self.assertNotIn("Both leases are idle", self.output)

    def test_scan_recheck_keeps_original_channel_and_never_runs_after_close(self):
        away = [*snapshot(False), snapshot(True, {"wifi": {"channel": 100}})[0]]
        result, bridge, _ = self.run_cli([reply(0x7F, 65535, 7)], setup=[b"", *away], extra_pings=(11,))
        self.assertEqual(result, 1)
        self.assertIn("PING channel changed from 6 to 11", self.output)
        self.assertEqual(bridge.rpc.call_count, 12)
        controls = [reply(4, 65535), reply(5, 1), reply(5, 2), reply(6, 3)]
        result, bridge, _ = self.run_cli(controls, setup=away)
        self.assertEqual(result, 1)
        self.assertEqual(bridge.ping.call_count, 2)
        self.assertIn("PING channel 6, got 100", self.output)

    def test_scan_busy_open_does_not_retry_an_unconfirmed_release(self):
        for failure in (TimeoutError(), b"unexpected"):
            result, bridge, _ = self.run_cli([reply(0x7F, 65535, 7)], setup=[failure])
            self.assertEqual(result, 1)
            self.assertEqual(bridge.rpc.call_args_list[7:], [call(4, peer=True, lease=LEASE)])
            self.assertEqual(bridge.ping.call_count, 1)
            self.assertEqual(bridge.exchange_wire.call_count, 1)
            self.assertIn("Wait 60 s", self.output)
            self.assertNotIn("STA lease released", self.output)

    def test_only_a_verified_open_scan_busy_allows_peer_release(self):
        busy = reply(0x7F, 65535, 7)
        for responses in ([busy[:-1] + bytes([busy[-1] ^ 1])], [reply(0x7F, 1, 7)], [reply(4, 65535, 7)],
                          [reply(0x7F, 65535, 5)], [reply(0x7F, 65535, 6)], [TimeoutError()],
                          [reply(4, 65535), reply(5, 1), reply(5, 2), reply(0x7F, 3, 7)]):
            result, bridge, _ = self.run_cli(responses)
            self.assertEqual(result, 1)
            self.assertEqual(bridge.exchange_wire.call_count, len(responses))
            self.assertEqual(bridge.rpc.call_count, 7)
            self.assertEqual(bridge.ping.call_count, 1)
            self.assertIn("Wait 60 s", self.output)

    def test_bad_or_uncertain_control_stops_all_requests(self):
        for failure in (TimeoutError(), KeyboardInterrupt(), bytes(32), reply(5, 2), reply(4, 1),
                        reply(0x7F, 1, 6), reply(0x7F, 1, 7), reply(5, 1, 5)):
            with self.subTest(failure=failure):
                result, bridge, _ = self.run_cli([reply(4, 65535), failure])
                self.assertEqual(result, 1)
                self.assertEqual(bridge.exchange_wire.call_count, 2)
                self.assertEqual(bridge.rpc.call_count, 7)
                self.assertEqual(bridge.ping.call_count, 1)
                self.assertIn("Wait 60 s", self.output)
                self.assertIn("HUSB", self.output)


if __name__ == "__main__":
    unittest.main()
